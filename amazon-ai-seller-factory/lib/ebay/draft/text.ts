/**
 * タイトル・説明文の下書き（TEXT DRAFT）
 * ===================================================================
 * ★やること
 *   商品の事実（ブランド・商品名・型番・状態・数量）から、出品用の
 *   タイトルと説明文の「下書き」を作ります。公開はしません。
 *
 * ★2通りの作り方（どちらで作ったかを必ず mode で返す）
 *   AI   … AIの鍵があるとき。事実だけを渡して文章にしてもらう。
 *   RULE … 鍵が無い・AIが失敗・AIの文章が決まりに合わないとき。
 *          ブランド → 商品名 → 型番 → 状態 → 数量 の順に組む。
 *
 * ★守ること
 *   - 原文にない事実を足さない（状態が不明なら状態は書かない）。
 *   - 断定表現（brand new / 100% authentic など）を混ぜない。
 *     入力に含まれていても取り除く。
 */

import { assertZoneAllowed } from '../zone';
import { getLlmProvider, LLM_GUARDRAILS, parseLlmJson } from '../../providers/llm';

/**
 * タイトルの上限文字数。
 * ★eBayの「80字」という上限は、公式specでは確認できていません。
 *   既定値として置いているだけです。違っていたらここだけ直してください。
 */
export const TITLE_MAX = 80;

/** 混ぜてはいけない断定表現（小文字で比較する） */
export const FORBIDDEN_PHRASES = [
  'brand new',
  '100% authentic',
  '100% genuine',
  'guaranteed authentic',
  'guaranteed genuine',
  'best price',
  'lowest price',
  'no.1',
  '#1',
];

export interface TextInput {
  title: string;
  brand?: string | null;
  /** 型番（わかる時だけ） */
  model?: string | null;
  /** 状態（わかる時だけ。例：Used / New） */
  condition?: string | null;
  qty?: number | null;
}

export interface TextDraft {
  mode: 'AI' | 'RULE';
  title: string;
  description: string;
  /** 長さ上限で語を落としたか */
  truncated: boolean;
  /** 落とした語（途中で切った印） */
  droppedWords: string[];
  /** AIで作れず規則ベースに切り替えた場合、その理由（切り替えていなければ null） */
  fallbackReason: string | null;
}

/** 断定表現を取り除く */
export function stripForbidden(s: string): string {
  let out = String(s || '');
  for (const p of FORBIDDEN_PHRASES) {
    const esc = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(esc, 'gi'), ' ');
  }
  return out.replace(/\s+/g, ' ').trim();
}

export function containsForbidden(s: string): boolean {
  const low = String(s || '').toLowerCase();
  return FORBIDDEN_PHRASES.some((p) => low.includes(p));
}

/** 上限を超えたら、語を後ろから落として収める */
export function fitTitle(raw: string): { title: string; truncated: boolean; droppedWords: string[] } {
  const words = raw.split(' ').filter(Boolean);
  const dropped: string[] = [];
  while (words.length > 1 && words.join(' ').length > TITLE_MAX) {
    dropped.unshift(words.pop() as string);
  }
  let title = words.join(' ');
  if (title.length > TITLE_MAX) {
    // 1語だけで上限を超える場合の最後の手段
    dropped.unshift(title.slice(TITLE_MAX));
    title = title.slice(0, TITLE_MAX);
  }
  return { title, truncated: dropped.length > 0, droppedWords: dropped };
}

/** 規則ベースで作る（ブランド＋商品名＋型番＋状態＋数量の順） */
export function ruleDraft(input: TextInput): TextDraft {
  const brand = stripForbidden(input.brand || '');
  const name = stripForbidden(input.title || '');
  const model = stripForbidden(input.model || '');
  const cond = stripForbidden(input.condition || '');
  const qty = input.qty && input.qty > 1 ? `Set of ${input.qty}` : '';

  const parts: string[] = [];
  const has = (x: string) => parts.join(' ').toLowerCase().includes(x.toLowerCase());
  // 商品名がすでにブランド名で始まっていれば、ブランドを二重に書かない
  if (brand && !name.toLowerCase().startsWith(brand.toLowerCase())) parts.push(brand);
  if (name) parts.push(name);
  if (model && !has(model)) parts.push(model);
  if (cond) parts.push(cond);
  if (qty) parts.push(qty);

  const fit = fitTitle(parts.join(' ').replace(/\s+/g, ' ').trim());

  const lines: string[] = [];
  if (brand) lines.push(`Brand: ${brand}`);
  if (name) lines.push(`Item: ${name}`);
  if (model) lines.push(`Model: ${model}`);
  if (cond) lines.push(`Condition: ${cond}`);
  if (qty) lines.push(`Quantity: ${input.qty}`);
  return {
    mode: 'RULE',
    title: fit.title,
    description: lines.join('\n'),
    truncated: fit.truncated,
    droppedWords: fit.droppedWords,
    fallbackReason: null,
  };
}

/** 規則ベースへ切り替える（理由つき） */
function fallback(input: TextInput, reason: string): TextDraft {
  return { ...ruleDraft(input), fallbackReason: reason };
}

/** タイトル・説明文の下書きを作る */
export async function draftText(input: TextInput): Promise<TextDraft> {
  await assertZoneAllowed('AI_TEXT_DRAFT');

  const provider = getLlmProvider();
  if (!provider.isReal) return ruleDraft(input);

  try {
    const facts = {
      brand: input.brand || null,
      title: input.title,
      model: input.model || null,
      condition: input.condition || null,
      quantity: input.qty ?? null,
    };
    const res = await provider.complete({
      system:
        `${LLM_GUARDRAILS}\n` +
        `あなたはeBay出品用の英語の下書きを作ります。与えられた事実だけを使い、` +
        `「brand new」「100% authentic」などの断定は使わない。状態が null なら状態は書かない。` +
        `出力は {"title": "...", "description": "..."} のJSONだけ。titleは${TITLE_MAX}文字以内。`,
      user: JSON.stringify(facts),
      maxTokens: 800,
      temperature: 0.2,
    });
    const parsed = parseLlmJson<{ title?: string; description?: string }>(res.text, {});
    const t = String(parsed.title || '').trim();
    const d = String(parsed.description || '').trim();
    if (!t || !d) return fallback(input, 'AIの返事にタイトルか説明文が無かった');
    if (containsForbidden(t) || containsForbidden(d)) return fallback(input, 'AIの文章に断定表現が含まれていた');
    const fit = fitTitle(t.replace(/\s+/g, ' '));
    return { mode: 'AI', title: fit.title, description: d, truncated: fit.truncated, droppedWords: fit.droppedWords, fallbackReason: null };
  } catch (e: any) {
    return fallback(input, `AIの呼び出しに失敗：${String(e?.message || e).slice(0, 120)}`);
  }
}
