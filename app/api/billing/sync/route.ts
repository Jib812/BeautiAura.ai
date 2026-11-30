import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import Razorpay from "razorpay";
import { getInsforgeAdmin } from "@/lib/insforge";
import { PLANS, PLAN_DAYS, isPlanKey } from "@/lib/billing-plans";

// GET /api/billing/sync?userId=...  -> payment history for the billing page
export async function GET(req: NextRequest) {
  const userId = req.nextUrl.searchParams.get("userId");
  if (!userId) {
    return NextResponse.json(
      { success: false, error: "Missing userId" },
      { status: 400 }
    );
  }

  try {
    const admin = getInsforgeAdmin();
    const { data, error } = await admin.database
      .from("payment_transactions")
      .select("id, plan, amount, currency, credits_allotted, status, created_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(50);

    if (error) {
      console.error("Billing history error:", error);
      return NextResponse.json(
        { success: false, error: "Could not load billing history" },
        { status: 500 }
      );
    }

    return NextResponse.json({ success: true, transactions: data ?? [] });
  } catch (error: any) {
    console.error("Billing history error:", error);
    return NextResponse.json(
      { success: false, error: error?.message || "Server error" },
      { status: 500 }
    );
  }
}

// POST /api/billing/sync -> verify the Razorpay payment, then add credits
export async function POST(req: NextRequest) {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;

  if (!keyId || !keySecret) {
    console.error("RAZORPAY_KEY_ID or RAZORPAY_KEY_SECRET is missing in .env");
    return NextResponse.json(
      { success: false, error: "Payments are not configured yet." },
      { status: 500 }
    );
  }

  try {
    const body = await req.json();
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      userId,
    } = body;

    if (
      !razorpay_order_id ||
      !razorpay_payment_id ||
      !razorpay_signature ||
      !userId
    ) {
      return NextResponse.json(
        { success: false, error: "Missing payment details" },
        { status: 400 }
      );
    }

    // 1. Check Razorpay's signature. This proves the payment is real.
    const expected = crypto
      .createHmac("sha256", keySecret)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");

    const a = Buffer.from(expected);
    const b = Buffer.from(String(razorpay_signature));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return NextResponse.json(
        { success: false, error: "Invalid payment signature" },
        { status: 400 }
      );
    }

    // 2. Read the order from Razorpay. The plan comes from the server, not the browser.
    const razorpay = new Razorpay({ key_id: keyId, key_secret: keySecret });
    const order = await razorpay.orders.fetch(razorpay_order_id);
    const notes: any = order.notes || {};
    const plan = notes.plan;

    if (!isPlanKey(plan) || notes.userId !== userId) {
      return NextResponse.json(
        { success: false, error: "Payment does not match this account" },
        { status: 400 }
      );
    }

    const planInfo = PLANS[plan];
    if (Number(order.amount) !== planInfo.amountPaise) {
      return NextResponse.json(
        { success: false, error: "Payment amount does not match the plan" },
        { status: 400 }
      );
    }

    const admin = getInsforgeAdmin();

    // 3. Save the payment. razorpay_payment_id is unique, so the same payment
    //    can never add credits twice.
    const { error: txError } = await admin.database
      .from("payment_transactions")
      .insert([
        {
          user_id: userId,
          plan,
          amount: `₹${planInfo.amountPaise / 100}`,
          currency: "INR",
          credits_allotted: planInfo.credits,
          status: "completed",
          razorpay_order_id,
          razorpay_payment_id,
        },
      ]);

    if (txError) {
      const err: any = txError;
      const duplicate =
        err?.code === "23505" || /duplicate|unique/i.test(err?.message || "");
      if (duplicate) {
        return NextResponse.json({ success: true, alreadyProcessed: true });
      }
      console.error("Could not save payment:", txError);
      return NextResponse.json(
        { success: false, error: "Could not record the payment" },
        { status: 500 }
      );
    }

    // 4. Add the credits and activate the plan
    const { data: user, error: userError } = await admin.database
      .from("users")
      .select("credits")
      .eq("id", userId)
      .maybeSingle();

    if (userError || !user) {
      console.error("User lookup failed after payment:", userError);
      await admin.database
        .from("payment_transactions")
        .delete()
        .eq("razorpay_payment_id", razorpay_payment_id);
      return NextResponse.json(
        { success: false, error: "User not found" },
        { status: 500 }
      );
    }

    const newCredits = (user.credits ?? 0) + planInfo.credits;
    const periodEnd = new Date(
      Date.now() + PLAN_DAYS * 24 * 60 * 60 * 1000
    ).toISOString();

    const { error: updateError } = await admin.database
      .from("users")
      .update({
        credits: newCredits,
        plan,
        plan_period_end: periodEnd,
        updated_at: new Date().toISOString(),
      })
      .eq("id", userId);

    if (updateError) {
      console.error("Could not add credits:", updateError);
      // Remove the record so the payment can be verified again
      await admin.database
        .from("payment_transactions")
        .delete()
        .eq("razorpay_payment_id", razorpay_payment_id);
      return NextResponse.json(
        {
          success: false,
          error: `Payment received but credits could not be added. Keep this payment id: ${razorpay_payment_id}`,
        },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      plan,
      credits: newCredits,
    });
  } catch (error: any) {
    console.error("Payment verification error:", error);
    return NextResponse.json(
      {
        success: false,
        error:
          error?.error?.description ||
          error?.message ||
          "Payment verification failed",
      },
      { status: 500 }
    );
  }
}