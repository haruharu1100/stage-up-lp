/**
 * eBay出品の下書きを作る（実行入口）
 * ===================================================================
 * 使い方：
 *   npx tsc -p tsconfig.ebay-draft.json
 *   node .verify-draft/scripts/ebay-draft-run.js --csv <ファイル>   （列: sku,title,brand,gtin,cost_jpy,qty）
 *   node .verify-draft/scripts/ebay-draft-run.js --from-db          （DBの products から）
 *
 * ★eBayへの出品・価格変更・在庫更新は一切しません。下書きを手元のDBに残すだけです。
 */

import { runDrafts, loadStockFromCsv, loadStockFromDb } from '../lib/ebay/draft/run';
import { loadCostSettings } from '../lib/ebay/draft/costSettings';

async function main() {
  const args = process.argv.slice(2);
  const csvIdx = args.indexOf('--csv');
  const useDb = args.includes('--from-db');
  if ((csvIdx < 0 && !useDb) || (csvIdx >= 0 && useDb)) {
    console.log('使い方: --csv <ファイル> か --from-db のどちらか1つを指定してください。');
    process.exit(1);
  }
  let items;
  if (csvIdx >= 0) {
    const p = args[csvIdx + 1];
    if (!p) {
      console.log('--csv の後ろにファイルのパスを指定してください。');
      process.exit(1);
    }
    items = loadStockFromCsv(p);
  } else {
    items = await loadStockFromDb();
  }

  const settings = loadCostSettings();
  console.log('値付けの方針: 売値は出しません（人が決めます）。eBay由来のデータは値付けに使いません。');
  console.log(
    `費用の設定: 手数料率=${settings.feeRate ?? '不明'} / 既定送料=${settings.defaultShippingJpy ?? '不明'}円` +
      '（config/ebay-cost-settings.json。null のままなら損益分岐点は出ません）',
  );

  const sum = await runDrafts(items, settings);
  console.log(`\n対象 ${sum.total} 件`);
  console.log('SKU\t判定\t売値\t損益分岐点(円)\t文章\tカテゴリ\t理由');
  for (const r of sum.rows) {
    console.log(
      [
        r.sku,
        r.outcome,
        r.outcome === 'DRAFT_READY' ? '（空・人が決める）' : '-',
        r.breakevenJpy ?? '出せない（設定不足）',
        r.textMode ?? '-',
        r.categoryNote || '-',
        r.reason,
      ].join('\t'),
    );
  }
  console.log(
    `\n内訳: DRAFT_READY ${sum.counts.DRAFT_READY} / DRAFT_BLOCKED ${sum.counts.DRAFT_BLOCKED} / ERROR ${sum.counts.ERROR}`,
  );
  console.log('\n★売値は空です。損益分岐点（これ以下だと赤字）は参考値で、売値の提案ではありません。売値は人が決めてください。');
  console.log('★これは下書きの作成だけです。eBayへの出品・価格変更・在庫更新は一切していません。');
  if (sum.counts.ERROR > 0) {
    console.log(`★ERROR が ${sum.counts.ERROR} 件ありました。終了コード1で終わります。`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error('失敗:', e);
  process.exit(1);
});
