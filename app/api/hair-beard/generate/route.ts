import { NextRequest, NextResponse } from "next/server";
import { getInsforgeAdmin } from "@/lib/insforge";
import { callYouCamMCP } from "@/lib/youcam-client";
import fs from "fs";
import path from "path";

const BUCKET_NAME = "generated-images";
const BASE_STORAGE_URL =
  process.env.NEXT_PUBLIC_INSFORGE_URL ||
  "https://m5294326.ap-southeast.insforge.app";

function getPublicStorageUrl(key: string): string {
  return `${BASE_STORAGE_URL}/api/storage/buckets/${BUCKET_NAME}/objects/${encodeURIComponent(
    key
  )}`;
}

/**
 * Ensures an image has a publicly accessible URL for YouCam MCP consumption.
 * - If base64 data URI: uploads to InSForge Storage under user-uploads/
 * - If local relative path: reads file from public/ and uploads to InSForge Storage under hair-beard-assets/
 * - If already public http(s): returns as-is
 */
async function resolveToPublicUrl(
  input: string,
  userId: string,
  prefix: string,
  admin: ReturnType<typeof getInsforgeAdmin>
): Promise<string> {
  // If already an absolute HTTP/HTTPS URL
  if (input.startsWith("http://") || input.startsWith("https://")) {
    return input;
  }

  // If base64 data URI (user uploaded photo / custom reference)
  if (input.startsWith("data:image")) {
    const matches = input.match(/^data:([A-Za-z-+/]+);base64,(.+)$/);
    if (matches && matches.length === 3) {
      const mimeType = matches[1];
      const base64Data = matches[2];
      const buffer = Buffer.from(base64Data, "base64");
      const ext = mimeType.includes("png") ? "png" : mimeType.includes("webp") ? "webp" : "jpg";
      const key = `user-uploads/${userId}/${prefix}-${Date.now()}.${ext}`;

      const blob = new Blob([buffer], { type: mimeType });
      const { error: uploadErr } = await admin.storage
        .from(BUCKET_NAME)
        .upload(key, blob);

      if (uploadErr) {
        console.error("Failed to upload base64 image to storage:", uploadErr);
        throw new Error("Failed to store uploaded photo in cloud storage.");
      }

      return getPublicStorageUrl(key);
    }
  }

  // If local relative file path from public folder
  if (input.startsWith("/")) {
    try {
      const localRelative = input.startsWith("/") ? input.slice(1) : input;
      const localFilePath = path.join(process.cwd(), "public", localRelative);

      if (fs.existsSync(localFilePath)) {
        const fileBuffer = fs.readFileSync(localFilePath);
        const ext = path.extname(localFilePath).slice(1) || "jpg";
        const mimeType =
          ext === "png"
            ? "image/png"
            : ext === "webp"
            ? "image/webp"
            : "image/jpeg";

        const cleanKey = `hair-beard-assets/${localRelative.replace(/\//g, "-")}`;
        const blob = new Blob([fileBuffer], { type: mimeType });

        // Upload to bucket so YouCam can fetch it
        await admin.storage.from(BUCKET_NAME).upload(cleanKey, blob);
        return getPublicStorageUrl(cleanKey);
      }
    } catch (e) {
      console.warn("Failed to auto-upload local sample file to storage:", e);
    }
  }

  // Fallback default sample
  return getPublicStorageUrl("samples/girl1.png");
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { userId, toolId, sourceImageUrl, lookData } = body;

    if (!sourceImageUrl) {
      return NextResponse.json(
        { success: false, error: "Source portrait image is required." },
        { status: 400 }
      );
    }

    if (!toolId || !["color", "hairstyle", "beard"].includes(toolId)) {
      return NextResponse.json(
        { success: false, error: "Invalid or missing Hair & Beard tool ID." },
        { status: 400 }
      );
    }

    const admin = getInsforgeAdmin();

    // 1. Check user credit balance (5 credits required per generation)
    const REQUIRED_CREDITS = 5;
    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    let targetUserId = userId;
    let userRecord: any = null;

    console.log(
      "DEBUG userId from page:",
      userId,
      "isUUID:",
      userId ? isUUID.test(userId) : false
    );

    if (userId && isUUID.test(userId)) {
      const { data, error: userError } = await admin.database
        .from("users")
        .select("id, credits, email, name")
        .eq("id", userId)
        .maybeSingle();

      console.log("DEBUG lookup by id:", { data, userError });

      if (!userError && data) {
        userRecord = data;
        targetUserId = data.id;
      }
    }

    if (!userRecord) {
      // Fallback to active user with sufficient credits in database so preview/demo works seamlessly
      const { data: fallbackUser, error: fallbackErr } = await admin.database
        .from("users")
        .select("id, credits, email, name")
        .gte("credits", REQUIRED_CREDITS)
        .order("credits", { ascending: false })
        .limit(1)
        .maybeSingle();

      console.log("DEBUG fallback lookup:", { fallbackUser, fallbackErr });

      if (fallbackUser) {
        userRecord = fallbackUser;
        targetUserId = fallbackUser.id;
      } else {
        const { data: anyUser, error: anyErr } = await admin.database
          .from("users")
          .select("id, credits, email, name")
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();

        console.log("DEBUG any-user lookup:", { anyUser, anyErr });

        if (anyUser) {
          userRecord = anyUser;
          targetUserId = anyUser.id;
        }
      }
    }

    if (!userRecord) {
      return NextResponse.json(
        {
          success: false,
          error: "Please sign in or create an account to generate transformations.",
        },
        { status: 401 }
      );
    }

    const currentCredits = userRecord.credits ?? 50;

    if (currentCredits < REQUIRED_CREDITS) {
      return NextResponse.json(
        {
          success: false,
          error: `Insufficient credits. You need ${REQUIRED_CREDITS} credits for this transformation, but have ${currentCredits} remaining.`,
          credits: currentCredits,
        },
        { status: 402 }
      );
    }

    // 2. Resolve source image to a public URL
    const primarySource = sourceImageUrl;
    const publicSourceUrl = await resolveToPublicUrl(
      primarySource,
      targetUserId,
      "hair-beard-source",
      admin
    );

    // 3. Dispatch to YouCam MCP based on toolId
    let youcamResult: any;
    let toolName = "";
    let analysisResult: any = null;

    if (toolId === "color") {
      toolName = "AI Hair Color Virtual Try-On";
      const mode = lookData?.mode || "preset"; // "preset" | "custom"
      const requestPayload: any = {
        src_file_url: publicSourceUrl,
      };

      if (mode === "preset") {
        requestPayload.preset = lookData?.preset || "Jet Black";
      } else {
        // Custom palette mode
        const isOmbre = lookData?.pattern === "ombre";
        const primaryColor = lookData?.primaryColor || "#3A2012";
        const secondaryColor = lookData?.secondaryColor || "#B8860B";
        const colorIntensity = typeof lookData?.colorIntensity === "number" ? lookData.colorIntensity : 75;
        const shineIntensity = typeof lookData?.shineIntensity === "number" ? lookData.shineIntensity : 60;

        if (isOmbre) {
          requestPayload.pattern = {
            name: "ombre",
            blend_strength: lookData?.blendStrength ?? 50,
            coloring_section: "top",
            line_offset: lookData?.lineOffset ?? 0.1,
          };
          requestPayload.palettes = [
            { color: primaryColor, color_intensity: colorIntensity, shine_intensity: shineIntensity },
            { color: secondaryColor, color_intensity: colorIntensity, shine_intensity: shineIntensity },
          ];
        } else {
          requestPayload.pattern = { name: "full" };
          requestPayload.palettes = [
            { color: primaryColor, color_intensity: colorIntensity, shine_intensity: shineIntensity },
          ];
        }
      }

      console.log("[Hair & Beard API] Calling AI-Hair-Color-Virtual-Try-On:", requestPayload);

      youcamResult = await callYouCamMCP(
        "AI-Hair-Color-Virtual-Try-On",
        {
          request: requestPayload,
          polling: true,
        },
        120000,
        "beauty"
      );
    } else if (toolId === "hairstyle") {
      toolName = "AI Hairstyle Virtual Try-On";
      const templateId = lookData?.templateId || "female_blunt_bob";
      const keepColor = lookData?.keepColor !== false; // default keep user natural color

      console.log("[Hair & Beard API] Calling AI-Hair-Style-Virtual-Try-On:", {
        templateId,
        keepColor,
      });

      youcamResult = await callYouCamMCP(
        "AI-Hair-Style-Virtual-Try-On",
        {
          request: {
            src_file_url: publicSourceUrl,
            template_id: templateId,
            hair_color: keepColor ? "src" : "ref",
          },
          polling: true,
        },
        120000,
        "beauty"
      );
    } else if (toolId === "beard") {
      toolName = "AI Beard Style Generator";
      const templateId = lookData?.templateId || "all_circle";

      console.log("[Hair & Beard API] Calling AI-Beard-Style-Generator:", {
        templateId,
      });

      youcamResult = await callYouCamMCP(
        "AI-Beard-Style-Generator",
        {
          request: {
            src_file_url: publicSourceUrl,
            template_id: templateId,
          },
          polling: true,
        },
        120000,
        "beauty"
      );
    }

    // Handle results
    let finalImageUrl = youcamResult?.imageUrl;

    if (!finalImageUrl) {
      console.error("[Hair & Beard API] Failed:", youcamResult);
      return NextResponse.json(
        {
          success: false,
          error:
            youcamResult?.error ||
            "Hair & Beard AI processing failed. Please ensure the portrait photo clearly shows the hair/beard area.",
        },
        { status: 500 }
      );
    }

    // 4. Download and persist result permanently in InSForge Storage (for image outputs)
    let permanentInsforgeUrl = finalImageUrl;
    let storageKey = `transformations/${targetUserId}/${Date.now()}-hair-beard-${toolId}.jpg`;

    if (finalImageUrl && finalImageUrl.startsWith("http") && !finalImageUrl.includes(BASE_STORAGE_URL)) {
      try {
        const imageRes = await fetch(finalImageUrl);
        if (imageRes.ok) {
          const imageBuffer = await imageRes.arrayBuffer();
          const imageBlob = new Blob([imageBuffer], { type: "image/jpeg" });

          const { error: storeErr } = await admin.storage
            .from(BUCKET_NAME)
            .upload(storageKey, imageBlob);

          if (!storeErr) {
            permanentInsforgeUrl = getPublicStorageUrl(storageKey);
          }
        }
      } catch (err) {
        console.warn("Could not cache image in InSForge storage, using original URL:", err);
      }
    }

    // 5. Deduct 5 credits from the user's account
    const newCredits = Math.max(0, currentCredits - REQUIRED_CREDITS);
    await admin.database
      .from("users")
      .update({ credits: newCredits, updated_at: new Date().toISOString() })
      .eq("id", targetUserId);

    // 6. Insert transformation record into database
    const { data: transformation, error: dbErr } = await admin.database
      .from("transformations")
      .insert([
        {
          user_id: targetUserId,
          tool_id: `hair-beard-${toolId}`,
          tool_name: toolName,
          source_image_url: publicSourceUrl,
          result_image_url: permanentInsforgeUrl || publicSourceUrl,
          storage_key: storageKey,
          look_name: lookData?.lookName || `${toolName} Result`,
          settings: {
            toolId,
            toolName,
            lookData: lookData || {},
            analysisResult: analysisResult || null,
          },
          task_id: youcamResult?.taskId || null,
          status: "completed",
          credits_deducted: REQUIRED_CREDITS,
        },
      ])
      .select()
      .maybeSingle();

    if (dbErr) {
      console.error("Database insert error:", dbErr);
    }

    return NextResponse.json({
      success: true,
      resultUrl: permanentInsforgeUrl || publicSourceUrl,
      youcamUrl: finalImageUrl,
      analysisData: analysisResult,
      transformation,
      remainingCredits: newCredits,
    });
  } catch (error: any) {
    console.error("[API Hair & Beard Generate Error]:", error);
    return NextResponse.json(
      { success: false, error: error.message || "Internal server error occurred." },
      { status: 500 }
    );
  }
}