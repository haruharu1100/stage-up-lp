/**
 * カテゴリ照会（TAXONOMY・読み取りだけ）
 * ===================================================================
 * 出典：https://developer.ebay.com/develop/api/spec/taxonomy_api.json
 *       info.version は v1.1.1（2026-12-19に取得）
 *
 * ★公式仕様で確認した事実
 *   - GET /commerce/taxonomy/v1/get_default_category_tree_id?marketplace_id=...
 *       （marketplace_id は必須）→ categoryTreeId が返る
 *   - GET /commerce/taxonomy/v1/category_tree/{category_tree_id}/get_category_suggestions?q=...
 *       （必須は path の category_tree_id と query の q）
 *   - 必要なscope は https://api.ebay.com/oauth/api_scope のみ
 *   - 仕様の原文：このメソッドは Sandbox では使えない。
 *     categoryName に意味の無い文字列が返る。
 *
 * ★だからこのファイルは
 *   - 本番(PRODUCTION)でなければ呼ばない（NOT_QUERIED を返す）
 *   - 鍵が無い・通信に失敗した時も NOT_QUERIED。
 *   - ★カテゴリを推測で作ることは絶対にしません。
 *   - 通信は必ず既存の ebayGet()（GETだけ）を通す。書き込みの関数は作りません。
 */

import { config } from '../../env';
import { ebayGet } from '../http';
import { getAccessToken, ebayHost } from '../auth';
import { assertZoneAllowed } from '../zone';

export type CategoryResult =
  | { status: 'QUERIED'; categoryId: string; categoryName: string; categoryTreeId: string }
  | { status: 'NOT_QUERIED'; reason: string };

export async function suggestCategory(title: string): Promise<CategoryResult> {
  // 自社出品に関わる読み取りとして、台帳を通す
  await assertZoneAllowed('OWN_LISTING_READ');

  if (!config.ebayIsProduction) {
    return { status: 'NOT_QUERIED', reason: 'Sandboxでは公式に非対応' };
  }
  const q = String(title || '').trim();
  if (!q) return { status: 'NOT_QUERIED', reason: '題名が空のため照会しません' };

  const tok = await getAccessToken();
  if (!tok.ok || !tok.token) {
    return { status: 'NOT_QUERIED', reason: `鍵が使えないため照会しません（${tok.reason}）` };
  }
  const base = { host: ebayHost(), token: tok.token, dataSource: config.ebayEnv };

  const tree = await ebayGet<any>(
    `/commerce/taxonomy/v1/get_default_category_tree_id?marketplace_id=${encodeURIComponent(config.ebayMarketplaceId)}`,
    { ...base, purpose: 'カテゴリツリーIDを読む' },
  );
  const treeId = tree.ok ? tree.body?.categoryTreeId : null;
  if (!treeId) {
    return { status: 'NOT_QUERIED', reason: `カテゴリツリーIDが取れませんでした（${tree.reason || '返事に無し'}）` };
  }

  const res = await ebayGet<any>(
    `/commerce/taxonomy/v1/category_tree/${encodeURIComponent(String(treeId))}/get_category_suggestions?q=${encodeURIComponent(q)}`,
    { ...base, purpose: 'カテゴリの候補を読む' },
  );
  const first = res.ok ? res.body?.categorySuggestions?.[0]?.category : null;
  if (!first?.categoryId) {
    return { status: 'NOT_QUERIED', reason: `カテゴリ候補が取れませんでした（${res.reason || '候補なし'}）` };
  }
  return {
    status: 'QUERIED',
    categoryId: String(first.categoryId),
    categoryName: String(first.categoryName || ''),
    categoryTreeId: String(treeId),
  };
}
