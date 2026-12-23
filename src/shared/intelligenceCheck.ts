export const INTELLIGENCE_CHECK_PROMPT = '生成一段鹈鹕骑自行车的 SVG 动画，使用 viewBox="0 0 800 600"，动画需无缝循环。使用 SMIL 或 CSS 实现动画，不使用 JavaScript，不引用外部资源。';

export const MAX_CHECK_CONCURRENCY = 8;
export const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
export const MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export interface IntelligenceCheckTarget {
  account_id: number;
  check_identity: string;
}

export interface IntelligenceCheckRequest extends IntelligenceCheckTarget {
  model: string;
  reasoning_effort: ReasoningEffort;
}

export interface IntelligenceCheckResult {
  text: string;
  model: string | null;
  reasoning_effort: string | null;
  incomplete: boolean;
}
