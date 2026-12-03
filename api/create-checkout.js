const Stripe = require("stripe");
const { createClient } = require("@supabase/supabase-js");
const { randomUUID } = require("crypto");

const SHIP_TO = ["US", "CA", "GB"];
function isDefinitiveStripeFailure(error) {
  return error.type === "StripeInvalidRequestError"
    && error.statusCode === 400;
}

module.exports = async (req, res) => {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const items = req.body?.items;

    if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
      return res.status(400).json({ error: "Your bag is empty." });
    }

    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

    const supabase = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SECRET_KEY
    );

    const trackingEnabled =
      process.env.INVENTORY_TRACKING_ENABLED === "true";

    const combinedItems = new Map();

    for (const it of items) {
      const id = String(it.id);
      const qty = Number(it.qty);

      if (!Number.isInteger(qty) || qty < 1 || qty > 20) {
        return res.status(400).json({ error: "Invalid quantity." });
      }

      combinedItems.set(id, (combinedItems.get(id) || 0) + qty);
    }

    const { data: products, error } = await supabase
      .from("products")
      .select("id,name,price,image_url,in_stock,stock_quantity")
      .in("id", [...combinedItems.keys()]);

    if (error) throw error;

    const byId = new Map(
      (products || []).map((p) => [String(p.id), p])
    );

    const site = (
      process.env.SITE_URL ||
      "https://www.juriahmoniqueadornments.com"
    ).replace(/\/$/, "");

    const line_items = [];
    const reservationItems = [];

    for (const [id, qty] of combinedItems) {
      const p = byId.get(id);

      if (!p) {
        return res.status(400).json({
          error: "An item in your bag is no longer available."
        });
      }

      if (p.in_stock === false) {
        return res.status(400).json({
          error: `${p.name} is sold out.`
        });
      }

      if (qty > 20) {
        return res.status(400).json({
          error: "Maximum quantity is 20 per product."
        });
      }

      if (trackingEnabled && qty > Number(p.stock_quantity || 0)) {
        return res.status(400).json({
          error: `Only ${p.stock_quantity || 0} of ${p.name} available.`
        });
      }

      const price = Math.round(Number(p.price) * 100);

      if (!Number.isSafeInteger(price) || price <= 0) {
        throw new Error("Invalid product price");
      }

      const img = /^https?:\/\//.test(p.image_url || "")
        ? p.image_url
        : `${site}/${p.image_url || ""}`;

      line_items.push({
        quantity: qty,
        price_data: {
          currency: "usd",
          unit_amount: price,
          product_data: {
            name: p.name,
            metadata: {
              supabase_product_id: String(p.id)
            },
            ...(p.image_url && img.startsWith("https://")
              ? { images: [img] }
              : {})
          }
        }
      });

      reservationItems.push({
        product_id: id,
        quantity: qty
      });
    }

    const reservationId = randomUUID();
    const expiresAt = Math.floor(Date.now() / 1000) + 1860;

    if (trackingEnabled) {
      const { error: reserveError } = await supabase.rpc(
        "reserve_inventory",
        {
          p_reservation_id: reservationId,
          p_items: reservationItems,
          p_expires_at: new Date(expiresAt * 1000).toISOString()
        }
      );

      if (reserveError) {
        console.error("Reservation error:", reserveError);

        return res.status(409).json({
          error: "Unable to reserve stock. Please refresh your bag and try again."
        });
      }
    }

   let session;

try {
  session = await stripe.checkout.sessions.create(
      {
        mode: "payment",
        line_items,
        shipping_address_collection: {
          allowed_countries: SHIP_TO
        },
        success_url: `${site}/success.html`,
        cancel_url: `${site}/index.html#products`,
        ...(trackingEnabled
          ? {
              expires_at: expiresAt,
              metadata: {
                reservation_id: reservationId
              }
            }
          : {})
      },
     {
  idempotencyKey: reservationId,
  maxNetworkRetries: 2,
  timeout: 10000
}
    );
} catch (stripeError) {
  if (trackingEnabled && isDefinitiveStripeFailure(stripeError)) {
    const { error: releaseError } = await supabase
      .from("inventory_reservations")
      .update({ status: "released" })
      .eq("reservation_id", reservationId)
      .eq("status", "pending");

    if (releaseError) {
      console.error("Reservation release failed:", releaseError);
    }
  }

  throw stripeError;
}
  
    if (trackingEnabled) {
      const { error: updateError } = await supabase
        .from("inventory_reservations")
        .update({ stripe_session_id: session.id })
        .eq("reservation_id", reservationId);

      if (updateError) throw updateError;
    }

    return res.status(200).json({ url: session.url });

  } catch (e) {
    console.error("create-checkout error:", e);

    return res.status(500).json({
      error: "Could not start checkout."
    });
  }
};
