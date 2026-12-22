import { NextRequest, NextResponse } from "next/server";
import Razorpay from "razorpay";
import { firestoreRequest } from "@/lib/firebase-admin";
import { checkBookable } from "@/lib/booking-logic";
import { legacySessions } from "@/lib/event-sessions";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  try {
    const { eventId, sessionId, ticketTypeId, quantity, name, email, phone } = await req.json();
    if (![eventId, sessionId, ticketTypeId].every(v => typeof v === "string" && v.length > 0) ||
        !Number.isInteger(quantity) || quantity < 1 || quantity > 10 ||
        typeof name !== "string" || !name.trim() || name.length > 160 ||
        typeof email !== "string" || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim()) || email.length > 254 ||
        typeof phone !== "string" || phone.length > 40) {
      return NextResponse.json({ error: "Invalid booking details" }, { status: 400 });
    }

    const raw = await firestoreRequest(`events/${encodeURIComponent(eventId)}`) as { fields?: Record<string, unknown> } | null;
    if (!raw) return NextResponse.json({ error: "Event unavailable" }, { status: 404 });
    const event = fromFirestore(raw.fields ?? {});
    const ticketTypes = event.ticketTypes as { id: string; price: number; sold?: number }[];
    const sessions = legacySessions({ ...event, ticketTypes: ticketTypes.map(t => ({ ...t, sold: t.sold ?? 0 })) } as never);
    const normalized = { ...event, sessions, ticketTypes } as Parameters<typeof checkBookable>[0];
    if (event.status !== "published") return NextResponse.json({ error: "Event unavailable" }, { status: 409 });
    const unavailable = checkBookable(normalized, sessionId, ticketTypeId, quantity);
    if (unavailable) return NextResponse.json({ error: "Selected tickets are unavailable" }, { status: 409 });
    const ticket = ticketTypes.find(t => t.id === ticketTypeId)!;
    const amountPaise = Math.round(ticket.price * quantity * 100);
    if (amountPaise < 100) return NextResponse.json({ error: "Invalid ticket price" }, { status: 400 });

    const bookingId = globalThis.crypto.randomUUID();
    const razorpay = new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID!, key_secret: process.env.RAZORPAY_KEY_SECRET! });
    const order = await razorpay.orders.create({ amount: amountPaise, currency: "INR", receipt: `aa_${bookingId}`.slice(0, 40) });
    await firestoreRequest(`paymentOrders/${encodeURIComponent(order.id)}`, {
      method: "PATCH", body: JSON.stringify({ fields: toFirestore({
        orderId: order.id, bookingId, eventId, sessionId, ticketTypeId, quantity, name: name.trim().slice(0, 160),
        email: email.trim().toLowerCase(), phone: phone.trim().slice(0, 40), amount: amountPaise,
        currency: "INR", status: "created", createdAt: new Date().toISOString(),
      }) }),
    });
    return NextResponse.json({ orderId: order.id, amount: order.amount, currency: order.currency, keyId: process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID });
  } catch (err) {
    console.error("Razorpay create-order error:", err instanceof Error ? err.message : "unknown error");
    return NextResponse.json({ error: "Failed to create order" }, { status: 500 });
  }
}

function fromFirestore(fields: Record<string, unknown>): Record<string, any> {
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, decode(value)]));
}
function decode(value: any): any {
  if (value?.stringValue !== undefined) return value.stringValue;
  if (value?.integerValue !== undefined) return Number(value.integerValue);
  if (value?.doubleValue !== undefined) return value.doubleValue;
  if (value?.booleanValue !== undefined) return value.booleanValue;
  if (value?.nullValue !== undefined) return null;
  if (value?.arrayValue) return (value.arrayValue.values ?? []).map(decode);
  if (value?.mapValue) return fromFirestore(value.mapValue.fields ?? {});
  return undefined;
}
function toFirestore(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encode(item)]));
}
function encode(value: any): any {
  if (value === null) return { nullValue: null };
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encode) } };
  if (typeof value === "object") return { mapValue: { fields: toFirestore(value) } };
  return { nullValue: null };
}
