import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import Razorpay from "razorpay";
import { getInsforgeAdmin } from "@/lib/insforge";

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID!,
  key_secret: process.env.RAZORPAY_KEY_SECRET!,
});

const CREDITS = { basic: 450, pro: 1000 } as const;
const DISPLAY_AMOUNT = { basic: "₹799", pro: "₹1999" } as const;

export async function POST(req: NextRequest) {
  // Raw body is required for signature verification
  const rawBody = await req.text();
  const signature = req.headers.get("x-razorpay-signature") || "";

  const expected = crypto
    .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET!)
    .update(rawBody)
    .digest("hex");

  const valid =
    expected.length === signature.length &&
    crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));

  if (!valid) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  const event = JSON.parse(rawBody);

  if (event.event === "payment.captured") {
    const payment = event.payload.payment.entity;
    const order = await razorpay.orders.fetch(payment.order_id);
    const userId = order.notes?.userId as string | undefined;
    const plan = order.notes?.plan === "pro" ? "pro" : "basic";

    if (userId) {
      const admin = getInsforgeAdmin();
      const { error } = await admin.database.rpc("fulfill_subscription_payment", {
        p_user_id: userId,
        p_plan: plan,
        p_stripe_session_id: payment.order_id,
        p_stripe_invoice_id: payment.id,
        p_stripe_customer_id: null,
        p_stripe_subscription_id: null,
        p_amount: DISPLAY_AMOUNT[plan],
        p_credits: CREDITS[plan],
      });
      if (error) {
        console.error("Webhook fulfillment error:", error);
        return NextResponse.json({ error: error.message }, { status: 500 }); // Razorpay will retry
      }
    }
  }

  return NextResponse.json({ received: true });
}