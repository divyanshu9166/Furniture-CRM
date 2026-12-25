import "server-only";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { geminiChat } from "@/lib/ai-agent/gemini";
import { buildPitchPrompt, parsePitch, signOff, templatePitch, type Pitch, type PitchInput, type PitchLanguage } from "@/lib/prospects/pitch";
import { categoryLabel } from "@/lib/prospects/store";

async function loadInput(id: number, language: PitchLanguage): Promise<PitchInput> {
  const [p, store] = await Promise.all([
    prisma.prospect.findUniqueOrThrow({ where: { id } }),
    prisma.storeSettings.findUnique({
      where: { id: 1 },
      select: { storeName: true, phone: true, whatsappNumber: true, reviewContext: true },
    }),
  ]);
  return {
    name: p.name,
    kind: categoryLabel(p.category) as PitchInput["kind"],
    city: p.city,
    isNew: p.newArrivalAt !== null,
    siteText: p.siteText,
    storeName: store?.storeName || "our furniture company",
    storePhone: store?.phone || store?.whatsappNumber || null,
    businessContext: store?.reviewContext ?? null,
    language,
  };
}

/** Write (or rewrite) the pitch for one prospect. Always returns something usable. */
export async function generatePitch(id: number, language: PitchLanguage): Promise<Pitch> {
  const input = await loadInput(id, language);
  let pitch: Pitch | null = null;
  // Second try only for a bad answer; quota, key and timeout errors would just repeat.
  for (let attempt = 0; attempt < 2 && !pitch; attempt++) {
    try {
      const raw = await geminiChat({
        prompt: buildPitchPrompt(input),
        maxTokens: 1500,
        temperature: attempt ? 0.3 : 0.6,
        topP: 0.9,
        timeoutMs: 20_000,
        json: true,
      });
      pitch = parsePitch(raw, input);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn("[prospects] AI pitch attempt failed:", message);
      if (/timed out|not set|error (400|401|403|404|429)/i.test(message)) break;
    }
  }
  pitch ??= templatePitch(input);
  const signature = signOff(input);
  pitch = { ...pitch, email: `${pitch.email}\n\n${signature}`, whatsapp: `${pitch.whatsapp}\n\n${signature}` };
  await prisma.prospect.update({
    where: { id },
    data: { pitch: pitch as unknown as Prisma.InputJsonValue, pitchAt: new Date() },
  });
  return pitch;
}

export async function savePitch(id: number, text: { subject: string; email: string; whatsapp: string }, contacted: boolean) {
  const current = await prisma.prospect.findUnique({ where: { id }, select: { pitch: true } });
  if (!current?.pitch) return false;
  await prisma.prospect.update({
    where: { id },
    data: {
      pitch: { ...(current.pitch as object), ...text },
      ...(contacted ? { contactedAt: new Date() } : {}),
    },
  });
  return true;
}
