/**
 * 規約の遵守（COMPLIANCE）
 * ===================================================================
 * ★目的
 *   eBay の API License Agreement は、eBay Content を使って
 *   「eBayに出す品物の値段を提案・モデル化すること」を、書面許諾なしでは禁じています。
 *   だから値付け（損益分岐点）の計算には、eBay由来のデータを一切入れません。
 *   このファイルは、それを「機械で」止めるための札と検問です。
 *
 * ★出典（2026-12-21 に公式ページの全文で確認）
 *   https://developer.ebay.com/join/api-license-agreement
 *   - 定義: eBay Content ＝ eBayに保存されeBayから取得した、情報・データ・画像などの全部。
 *           「eBayとは独立に適法に得た情報」は含まれない。
 *   - RESTRICTED ACTIVITIES: eBay Content を、単独でも第三者情報と組み合わせても、
 *           eBayに出す品物の値段の提案・モデル化に使うことは、書面許諾がなければ不可。
 *
 * ★この設計の読み（※最終確認はeBayへの照会が必要。台帳は UNKNOWN のまま）
 *   仕入原価・自分が払った送料・人が設定に入れた手数料率は「eBayとは独立に得た情報」。
 *   それだけで出す「損益分岐点」は、eBay Content を使っていないので上の禁止に当たらない、と読む。
 *   この読みが正しいかは「不明」。確定ではない。
 */

/** データの出どころの札。OWN＝自社・人が入れた物／EBAY＝eBayから取得した物 */
export type DataOrigin = 'OWN' | 'EBAY';

export interface TaggedSource {
  /** 何のデータか（例：「仕入原価」） */
  label: string;
  origin: DataOrigin;
}

/** 条文の出典 */
export const LICENSE_SOURCE_URL = 'https://developer.ebay.com/join/api-license-agreement';
export const LICENSE_CHECKED_AT = '2026-12-21';

/** eBay Content の定義（原文） */
export const EBAY_CONTENT_DEFINITION =
  'eBay Content means all of the information, data, content, images, and other material stored by and retrieved from eBay. ' +
  'eBay Content does not include information that you lawfully obtain independent of eBay.';

/** 書面許諾がなければ禁止の行為（要点。原文は出典URL） */
export const RESTRICTED_ACTIVITIES: readonly string[] = [
  'eBay Content を使って、eBayに出す品物の値段を提案・モデル化すること（単独でも第三者情報との組み合わせでも）',
  '他サイトの価格変動に応じてeBayの出品価格を自動で改定すること（seller arbitrage）',
  '売れた品物を他サイトから自動で注文すること／他サイトで買った物の追跡番号をeBayに入れること',
  '出品者・購入者データの集計、出品者の成績に関するデータの派生（自分のデータについても許諾が要ると読める）',
  'Restricted APIs（市場動向・値付け戦略・販売数量を返すAPI）で値付けツールを作ること（Section 8.5・別途の書面許諾が必要）',
];

export class EbayContentInPricingError extends Error {
  constructor(public readonly offending: TaggedSource[]) {
    super(
      `値付けにeBay由来のデータ（${offending.map((s) => s.label).join('、')}）が渡されました。` +
        'eBayの規約（API License Agreement）で、eBay Content を値付けに使うことは書面許諾なしでは禁止されています。計算を止めます。',
    );
    this.name = 'EbayContentInPricingError';
  }
}

/**
 * EBAY の札が1つでも値付けに渡ったら止める。
 * ★限界（正直に書く）: 機械で強制できているのは「札が付いた物」だけ。
 *   assessCost の extraSources は呼び出し側の自己申告で、札を付け忘れた／OWNと偽った物は検知できない。
 *   それを補うため、値付け系ファイルが eBay系・DB・通信のファイルを import していないことを
 *   自己検査（import 検問）で静的に確かめている。
 */
export function assertOwnDataOnly(sources: readonly TaggedSource[]): void {
  const bad = sources.filter((s) => s.origin !== 'OWN');
  if (bad.length > 0) throw new EbayContentInPricingError(bad);
}
