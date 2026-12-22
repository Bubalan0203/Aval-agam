import { NextRequest, NextResponse } from "next/server";
import { v2 as cloudinary } from "cloudinary";
import { requestIsAdmin } from "@/lib/firebase-admin";

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key:    process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

export async function POST(req: NextRequest) {
  try {
    if (!await requestIsAdmin(req)) return NextResponse.json({ error: "Administrator access required" }, { status: 401 });
    const formData = await req.formData();
    const file = formData.get("file") as File | null;
    const folder = (formData.get("folder") as string) || "Avalagam";

    if (!file) return NextResponse.json({ error: "No file provided" }, { status: 400 });
    const allowedTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"]);
    if (!allowedTypes.has(file.type)) {
      return NextResponse.json({ error: "Only image files are allowed" }, { status: 400 });
    }
    if (file.size > 8 * 1024 * 1024) {
      return NextResponse.json({ error: "Image must be under 8MB" }, { status: 400 });
    }
    // Only allow uploads into this app's folders
    if (folder !== "Avalagam" && !folder.startsWith("Avalagam/")) {
      return NextResponse.json({ error: "Invalid folder" }, { status: 400 });
    }

    const bytes = await file.arrayBuffer();
    const buffer = Buffer.from(bytes);
    const signature = buffer.subarray(0, 12).toString("hex");
    const validContent = file.type === "image/jpeg" ? signature.startsWith("ffd8ff")
      : file.type === "image/png" ? signature.startsWith("89504e470d0a1a0a")
      : file.type === "image/gif" ? ["474946383761", "474946383961"].some(s => signature.startsWith(s))
      : file.type === "image/webp" ? signature.startsWith("52494646") && signature.slice(16, 24) === "57454250"
      : file.type === "image/avif" ? signature.slice(8, 16) === "6674797061766966"
      : false;
    if (!validContent) return NextResponse.json({ error: "File content does not match an allowed image type" }, { status: 400 });
    const base64 = `data:${file.type};base64,${buffer.toString("base64")}`;

    const result = await cloudinary.uploader.upload(base64, {
      folder,
      resource_type: "image",
      transformation: [{ quality: "auto", fetch_format: "auto" }],
    });

    return NextResponse.json({ url: result.secure_url, publicId: result.public_id });
  } catch (err: unknown) {
    console.error("Cloudinary upload error:", err instanceof Error ? err.message : "unknown error");
    return NextResponse.json({ error: "Upload failed" }, { status: 500 });
  }
}
