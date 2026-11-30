import { NextRequest, NextResponse } from "next/server";
import Razorpay from "razorpay";
import { getInsforgeAdmin } from "@/lib/insforge";
import { PLANS, isPlanKey } from "@/lib/billing-plans";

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
    const { plan, userId } = await req.json();

    if (!userId || typeof userId !== "string") {
      return NextResponse.json(
        { success: false, error: "Missing userId" },
        { status: 400 }
      );
    }

    if (!isPlanKey(plan)) {
      return NextResponse.json(
        { success: false, error: "Invalid plan" },
        { status: 400 }
      );
    }

    // Make sure this user really exists in our database
    const admin = getInsforgeAdmin();
    const { data: user, error: userError } = await admin.database
      .from("users")
      .select("id")
      .eq("id", userId)
      .maybeSingle();

    if (userError || !user) {
      console.error("Create order: user lookup failed:", userError);
      return NextResponse.json(
        { success: false, error: "User not found" },
        { status: 404 }
      );
    }

    const razorpay = new Razorpay({ key_id: keyId, key_secret: keySecret });

    const order = await razorpay.orders.create({
      amount: PLANS[plan].amountPaise,
      currency: "INR",
      receipt: `rcpt_${userId.slice(0, 8)}_${Date.now()}`, // max 40 characters
      notes: { userId, plan },
    });

    return NextResponse.json({
      success: true,
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId, // the public key id is safe to send to the browser
    });
  } catch (error: any) {
    console.error("Create order error:", error);
    return NextResponse.json(
      {
        success: false,
        error:
          error?.error?.description ||
          error?.message ||
          "Failed to create order",
      },
      { status: 500 }
    );
  }
}