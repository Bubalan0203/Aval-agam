import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import Razorpay from "razorpay";
import { firebaseProjectId, firestoreRequest, getFirebaseAccessToken } from "@/lib/firebase-admin";
import { checkBookable } from "@/lib/booking-logic";
import { legacySessions } from "@/lib/event-sessions";

export const runtime = "nodejs";

type FValue = Record<string, any>;
const enc = (v: any): FValue => v === null || v === undefined ? { nullValue: null } : typeof v === "string" ? { stringValue: v } : typeof v === "boolean" ? { booleanValue: v } : typeof v === "number" ? Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v } : Array.isArray(v) ? { arrayValue: { values: v.map(enc) } } : { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, enc(x)])) } };
const fields = (obj: Record<string, any>) => Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, enc(v)]));
const dec = (v: any): any => v?.stringValue !== undefined ? v.stringValue : v?.integerValue !== undefined ? Number(v.integerValue) : v?.doubleValue !== undefined ? v.doubleValue : v?.booleanValue !== undefined ? v.booleanValue : v?.nullValue !== undefined ? null : v?.arrayValue ? (v.arrayValue.values ?? []).map(dec) : v?.mapValue ? Object.fromEntries(Object.entries(v.mapValue.fields ?? {}).map(([k, x]) => [k, dec(x)])) : undefined;

export async function POST(req: NextRequest) {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = await req.json();
    if (![razorpay_order_id, razorpay_payment_id, razorpay_signature].every(v => typeof v === "string" && v.length > 0 && v.length < 256)) return NextResponse.json({ verified: false, error: "Missing payment fields" }, { status: 400 });
    const secret = process.env.RAZORPAY_KEY_SECRET;
    if (!secret) throw new Error("Razorpay secret is not configured");
    const expected = crypto.createHmac("sha256", secret).update(`${razorpay_order_id}|${razorpay_payment_id}`).digest();
    const supplied = Buffer.from(razorpay_signature, "hex");
    if (supplied.length !== expected.length || !crypto.timingSafeEqual(expected, supplied)) return NextResponse.json({ verified: false, error: "Invalid signature" }, { status: 400 });

    const razorpay = new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID!, key_secret: secret });
    const [payment, orderDoc] = await Promise.all([
      razorpay.payments.fetch(razorpay_payment_id),
      firestoreRequest(`paymentOrders/${encodeURIComponent(razorpay_order_id)}`) as Promise<{ fields?: FValue; updateTime?: string } | null>,
    ]);
    if (!orderDoc) return NextResponse.json({ verified: false, error: "Order not found" }, { status: 404 });
    const order = Object.fromEntries(Object.entries(orderDoc.fields ?? {}).map(([k, v]) => [k, dec(v)]));
    if (payment.order_id !== razorpay_order_id || payment.status !== "captured" || payment.amount !== order.amount || payment.currency !== order.currency) return NextResponse.json({ verified: false, error: "Payment is not captured or does not match the order" }, { status: 400 });
    if (order.status === "finalized") return NextResponse.json({ verified: true, bookingId: order.bookingId, refundRequired: order.bookingStatus === "refund_required" });
    if (order.status !== "created") return NextResponse.json({ verified: false, error: "Order is not payable" }, { status: 409 });

    const eventDoc = await firestoreRequest(`events/${encodeURIComponent(order.eventId)}`) as { fields?: FValue; updateTime?: string } | null;
    if (!eventDoc) throw new Error("Event record missing");
    const event = Object.fromEntries(Object.entries(eventDoc.fields ?? {}).map(([k, v]) => [k, dec(v)])) as Record<string, any>;
    const ticketTypes = event.ticketTypes ?? [];
    const sessions = legacySessions({ sessions: event.sessions, date: event.date ?? "", startTime: event.startTime ?? "", endTime: event.endTime ?? "", ticketTypes: ticketTypes.map((t: any) => ({ ...t, sold: t.sold ?? 0 })) });
    const current = { ...event, sessions, ticketTypes };
    const issue = event.status !== "published" ? "Event unavailable" : checkBookable(current, order.sessionId, order.ticketTypeId, order.quantity);
    const session = sessions.find(s => s.id === order.sessionId);
    const ticket = ticketTypes.find((t: any) => t.id === order.ticketTypeId);
    const bookingId = order.bookingId;
    const booking = {
      eventId: order.eventId, sessionId: order.sessionId, sessionDate: session?.date ?? "", sessionStartTime: session?.startTime ?? "", sessionEndTime: session?.endTime ?? "",
      status: issue ? "refund_required" : "confirmed", seatsHeld: !issue, eventTitle: event.title ?? "", venue: event.location ?? "",
      name: order.name, email: order.email, phone: order.phone, ticketTypeId: order.ticketTypeId, ticketType: ticket?.name ?? "", unitPrice: ticket?.price ?? 0,
      quantity: order.quantity, amount: order.amount / 100, paymentMethod: "razorpay", paymentId: razorpay_payment_id, source: "website",
      history: [{ at: new Date().toISOString(), by: "payment", action: issue ? "payment_received_no_seats" : "booked", ...(issue ? { note: issue } : {}) }],
      ...(issue ? { failureReason: issue } : {}), confirmationEmailSentAt: null, bookedAt: new Date().toISOString(),
    };
    const project = firebaseProjectId();
    const writes: any[] = [
      { update: { name: `projects/${project}/databases/(default)/documents/paymentOrders/${razorpay_order_id}`, fields: fields({ ...order, status: "finalized", paymentId: razorpay_payment_id, bookingStatus: booking.status, finalizedAt: new Date().toISOString() }) }, updateMask: { fieldPaths: ["status", "paymentId", "bookingStatus", "finalizedAt"] }, ...(orderDoc.updateTime ? { currentDocument: { updateTime: orderDoc.updateTime } } : {}) },
      { update: { name: `projects/${project}/databases/(default)/documents/bookings/${bookingId}`, fields: fields(booking) }, currentDocument: { exists: false } },
    ];
    if (!issue) {
      const eventName = `projects/${project}/databases/(default)/documents/events/${order.eventId}`;
      writes.push({ update: { name: eventName, fields: fields({ sessions: sessions.map(s => s.id === order.sessionId ? { ...s, sold: { ...s.sold, [order.ticketTypeId]: (s.sold[order.ticketTypeId] ?? 0) + order.quantity } } : s) }) }, updateMask: { fieldPaths: ["sessions"] }, currentDocument: { updateTime: eventDoc.updateTime } });
    }
    const base = `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents`;
    const commit = await fetch(`${base}:commit`, { method: "POST", headers: { Authorization: `Bearer ${await getFirebaseAccessToken()}`, "Content-Type": "application/json" }, body: JSON.stringify({ writes }) });
    if (!commit.ok) throw new Error(`Could not finalize booking (${commit.status})`);
    return NextResponse.json({ verified: true, bookingId, refundRequired: Boolean(issue) });
  } catch (err) {
    console.error("Razorpay verify error:", err instanceof Error ? err.message : "unknown error");
    return NextResponse.json({ verified: false, error: "Verification failed" }, { status: 500 });
  }
}

