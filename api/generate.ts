// ─────────────────────────────────────────────────────────────
// POST /api/generate  (Vercel Node Serverless Function)
//
// 변경 의도(Phase 1):
//   프론트(src/lib/api.ts)에서 받은 사용자 입력을 Gemini(2.5 Flash, 무료 티어)로
//   보내 AppOutput(reportMarkdown 제외) 구조의 JSON 을 생성해 반환.
//   (Anthropic 은 무료 티어가 없어 Gemini 무료 티어로 진행)
//
// 흐름:
//   Frontend → src/lib/api.ts → (이 함수) → Gemini API → JSON 반환
//   실패(4xx/5xx/파싱오류) 시 프론트가 buildOutputLocal 로 fallback.
//
// 보안:
//   GEMINI_API_KEY 는 Vercel 환경변수에서만 읽는다. 프론트에 절대 노출 금지.
//   (VITE_ 접두어를 쓰지 않으므로 프론트 번들에 포함되지 않음)
// ─────────────────────────────────────────────────────────────

import type { VercelRequest, VercelResponse } from "@vercel/node";
import { GoogleGenAI } from "@google/genai";
import { STRATEGY_SCHEMA, SYSTEM_PROMPT, buildUserPrompt } from "./_schema";

// 기본 모델: Gemini 2.5 Flash (무료 티어 + 구조화 출력 지원).
// 더 가벼운/다른 모델로 바꾸려면 이 상수만 교체.
const MODEL = "gemini-2.5-flash";
const MAX_OUTPUT_TOKENS = 32000;
const MAX_FIELD_LEN = 2000;

function str(v: unknown, max = MAX_FIELD_LEN): string {
  return typeof v === "string" ? v.slice(0, max) : "";
}

// /api/generate 입력값 검증 (검수 체크리스트 항목)
function validateInput(body: unknown):
  | { ok: true; input: Record<string, unknown> }
  | { ok: false; error: string } {
  if (!body || typeof body !== "object") return { ok: false, error: "본문이 비어 있습니다." };
  const b = body as Record<string, unknown>;

  const niche = str(b.niche);
  const goal = str(b.goal);
  const target = str(b.target);
  if (!niche.trim() || !goal.trim() || !target.trim()) {
    return { ok: false, error: "필수 입력값(분야·목표·타깃)이 누락되었습니다." };
  }

  const rawSources = Array.isArray(b.benchmarkSources) ? b.benchmarkSources : [];
  const benchmarkSources = rawSources.slice(0, 10).map((s) => {
    const o = (s && typeof s === "object" ? s : {}) as Record<string, unknown>;
    return { type: str(o.type, 40), value: str(o.value), note: str(o.note) };
  });

  const advanced =
    b.advanced && typeof b.advanced === "object" ? (b.advanced as Record<string, unknown>) : {};

  return {
    ok: true,
    input: {
      niche,
      goal,
      target,
      offer: str(b.offer),
      conversionPath: str(b.conversionPath),
      benchmarkSources,
      advanced,
    },
  };
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "POST만 허용됩니다." });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: "서버에 GEMINI_API_KEY 가 설정되지 않았습니다." });
  }

  // Vercel 은 application/json 본문을 자동 파싱하지만, 문자열로 올 경우도 대비
  let body: unknown = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      return res.status(400).json({ error: "JSON 본문 파싱 실패" });
    }
  }

  const v = validateInput(body);
  if (!v.ok) return res.status(400).json({ error: v.error });

  try {
    const ai = new GoogleGenAI({ apiKey });

    // Gemini 가 일시적으로 혼잡(503/UNAVAILABLE)하거나 rate limit(429)일 때 짧게 재시도.
    // 그래도 실패하면 throw → 아래 catch → 프론트가 buildOutputLocal 로 fallback.
    const callGemini = () =>
      ai.models.generateContent({
        model: MODEL,
        contents: buildUserPrompt(v.input),
        config: {
          systemInstruction: SYSTEM_PROMPT,
          responseMimeType: "application/json",
          responseSchema: STRATEGY_SCHEMA,
          maxOutputTokens: MAX_OUTPUT_TOKENS,
          // 2.5 Flash 의 thinking 토큰이 출력 예산을 잠식하지 않도록 끔
          thinkingConfig: { thinkingBudget: 0 },
        },
      });

    let response;
    for (let attempt = 1; ; attempt++) {
      try {
        response = await callGemini();
        break;
      } catch (err) {
        const status = (err as { status?: number })?.status;
        if ((status === 503 || status === 429) && attempt < 3) {
          await new Promise((r) => setTimeout(r, 1500 * attempt));
          continue;
        }
        throw err;
      }
    }

    const text = response.text;
    if (!text) return res.status(502).json({ error: "빈 응답" });

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return res.status(502).json({ error: "응답 JSON 파싱 실패" });
    }

    return res.status(200).json(parsed);
  } catch (e) {
    const message = e instanceof Error ? e.message : "알 수 없는 오류";
    return res.status(502).json({ error: `생성 실패: ${message}` });
  }
}
