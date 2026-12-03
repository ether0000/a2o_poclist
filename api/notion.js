/**
 * Vercel Serverless Function: /api/notion
 * -------------------------------------------------------------------------
 * 零外部套件依賴（使用 Node.js 18+ 內建 fetch 直接呼叫 Notion REST API）
 *
 * 支援的操作：
 * - GET    /api/notion            讀取整個 Notion 資料庫（自動處理分頁）
 * - POST   /api/notion            新增一筆跟團紀錄
 * - PATCH  /api/notion            更新單筆紀錄（支援同卡面圖片同步）或批次更新物流／付款狀態
 * - DELETE /api/notion?id=PAGE_ID 封存（刪除）指定紀錄
 *
 * 需於 Vercel 專案設定的環境變數：
 * - NOTION_TOKEN       : Notion Integration 的 Internal Integration Secret
 * - NOTION_DATABASE_ID : 目標 Notion 資料庫 ID（32 碼英數）
 */

const NOTION_API_BASE = 'https://api.notion.com/v1';
const NOTION_VERSION = '2022-06-28';

/**
 * 安全解析 req.body（兼容已解析物件或純文字 JSON）
 */
function parseRequestBody(req) {
  if (!req.body) return {};
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  return req.body;
}

/**
 * 統一呼叫 Notion REST API 的輔助函式
 */
async function notionFetch(endpoint, options = {}) {
  const token = (process.env.NOTION_TOKEN || '').trim();
  if (!token) {
    throw new Error('伺服器尚未設定環境變數 NOTION_TOKEN');
  }

  const res = await fetch(`${NOTION_API_BASE}${endpoint}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      'Notion-Version': NOTION_VERSION,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data.message || `Notion API 錯誤 (HTTP ${res.status})`;
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return data;
}

/**
 * 讀取 Notion 欄位值並轉成前端使用的扁平格式
 */
function parseNotionPage(page) {
  const p = page.properties || {};

  const getTitle = (prop) =>
    prop?.title?.map((t) => t.plain_text).join('') || '';
  const getText = (prop) =>
    prop?.rich_text?.map((t) => t.plain_text).join('') || '';
  const getSelect = (prop) =>
    prop?.select?.name || prop?.status?.name || '';
  const getMultiSelect = (prop) =>
    (prop?.multi_select || []).map((m) => m.name).join(', ');
  const getNumber = (prop) =>
    typeof prop?.number === 'number' ? prop.number : '';
  const getUrl = (prop) => prop?.url || '';

  return {
    id: page.id,
    '訂單名稱': getTitle(p['訂單名稱']),
    '通路': getSelect(p['通路']),
    '同批次團序': getSelect(p['同批次團序']) || '單團',
    '活動／批次': getSelect(p['活動／批次']) || '一般特典',
    '成員': getMultiSelect(p['成員']),
    '小卡張數': getNumber(p['小卡張數']) === '' ? 0 : getNumber(p['小卡張數']),
    '配置類型': getSelect(p['配置類型']) || '單卡',
    '版本／品項明細': getText(p['版本／品項明細']),
    '購買途徑': getSelect(p['購買途徑']),
    '本體價格': getNumber(p['本體價格']),
    '二補金額': getNumber(p['二補金額']),
    '已收回金額': getNumber(p['已收回金額']),
    '付款狀態': getSelect(p['付款狀態']) || '已付本體(待二補)',
    '物流狀態': getSelect(p['物流狀態']) || '未出貨',
    '小卡圖片 URL': getUrl(p['小卡圖片 URL']),
    '圖片狀態': getSelect(p['圖片狀態']) || '未出圖',
    '歸屬狀態': getSelect(p['歸屬狀態']) || '自留',
    '快速連結': getUrl(p['快速連結']),
    '備註': getText(p['備註']),
  };
}

/**
 * 將前端送來的表單資料轉成 Notion API properties 格式
 */
function buildNotionProperties(payload) {
  const props = {};

  const toNumberOrNull = (val) => {
    if (val === '' || val === null || val === undefined) return null;
    const n = Number(val);
    return Number.isNaN(n) ? null : n;
  };

  const toSelectOrNull = (val) => {
    const clean = String(val || '').trim();
    return clean ? { select: { name: clean } } : { select: null };
  };

  const toUrlOrNull = (val) => {
    let clean = String(val || '').trim();
    // 過濾掉未上傳至圖床的 Base64 字串，避免超過 Notion URL 長度上限
    if (!clean || clean.startsWith('data:image')) return { url: null };
    // 若使用者忘記加 http(s)://，自動補上 https:// 以符合 Notion URL 驗證
    if (!/^https?:\/\//i.test(clean)) {
      clean = `https://${clean}`;
    }
    return { url: clean };
  };

  if ('訂單名稱' in payload) {
    props['訂單名稱'] = {
      title: [{ text: { content: String(payload['訂單名稱'] || '').trim() } }],
    };
  }
  if ('通路' in payload) props['通路'] = toSelectOrNull(payload['通路']);
  if ('同批次團序' in payload) props['同批次團序'] = toSelectOrNull(payload['同批次團序']);
  if ('活動／批次' in payload) props['活動／批次'] = toSelectOrNull(payload['活動／批次']);

  if ('成員' in payload) {
    const members = String(payload['成員'] || '')
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((name) => ({ name }));
    props['成員'] = { multi_select: members };
  }

  if ('小卡張數' in payload) props['小卡張數'] = { number: toNumberOrNull(payload['小卡張數']) ?? 0 };
  if ('配置類型' in payload) props['配置類型'] = toSelectOrNull(payload['配置類型']);
  if ('版本／品項明細' in payload) {
    props['版本／品項明細'] = {
      rich_text: [{ text: { content: String(payload['版本／品項明細'] || '') } }],
    };
  }
  if ('購買途徑' in payload) props['購買途徑'] = toSelectOrNull(payload['購買途徑']);
  if ('本體價格' in payload) props['本體價格'] = { number: toNumberOrNull(payload['本體價格']) };
  if ('二補金額' in payload) props['二補金額'] = { number: toNumberOrNull(payload['二補金額']) };
  if ('已收回金額' in payload) props['已收回金額'] = { number: toNumberOrNull(payload['已收回金額']) };
  if ('付款狀態' in payload) props['付款狀態'] = toSelectOrNull(payload['付款狀態']);
  if ('物流狀態' in payload) props['物流狀態'] = toSelectOrNull(payload['物流狀態']);
  if ('小卡圖片 URL' in payload) props['小卡圖片 URL'] = toUrlOrNull(payload['小卡圖片 URL']);
  if ('圖片狀態' in payload) props['圖片狀態'] = toSelectOrNull(payload['圖片狀態']);
  if ('歸屬狀態' in payload) props['歸屬狀態'] = toSelectOrNull(payload['歸屬狀態']);
  if ('快速連結' in payload) props['快速連結'] = toUrlOrNull(payload['快速連結']);
  if ('備註' in payload) {
    props['備註'] = {
      rich_text: [{ text: { content: String(payload['備註'] || '') } }],
    };
  }

  return props;
}

/**
 * 讀取整個 Notion 資料庫（自動翻頁，突破單次 100 筆限制）
 */
async function listAllPages(databaseId) {
  let results = [];
  let cursor = undefined;

  while (true) {
    const body = { page_size: 100 };
    if (cursor) body.start_cursor = cursor;

    const data = await notionFetch(`/databases/${databaseId}/query`, {
      method: 'POST',
      body: JSON.stringify(body),
    });

    results = results.concat(data.results || []);
    if (!data.has_more || !data.next_cursor) break;
    cursor = data.next_cursor;
  }

  return results.map(parseNotionPage);
}

/**
 * Vercel Serverless Function 主入口
 */
export default async function handler(req, res) {
  // 基本 CORS 標頭
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const databaseId = (process.env.NOTION_DATABASE_ID || '').trim();
  if (!databaseId) {
    return res.status(500).json({ error: '伺服器尚未設定環境變數 NOTION_DATABASE_ID' });
  }

  const body = parseRequestBody(req);

  try {
    // 1. 讀取所有小卡紀錄
    if (req.method === 'GET') {
      const records = await listAllPages(databaseId);
      return res.status(200).json({ records });
    }

    // 2. 新增單筆紀錄（若有同卡面圖片同步需求，可順便更新其他團）
    if (req.method === 'POST') {
      const { record, syncSiblingIds = [] } = body;
      if (!record || !record['訂單名稱']) {
        return res.status(400).json({ error: '缺少必要欄位：訂單名稱' });
      }

      const created = await notionFetch('/pages', {
        method: 'POST',
        body: JSON.stringify({
          parent: { database_id: databaseId },
          properties: buildNotionProperties(record),
        }),
      });

      // 同步更新同卡面其他跟團的圖片與圖片狀態
      if (Array.isArray(syncSiblingIds) && syncSiblingIds.length > 0) {
        const imgProps = buildNotionProperties({
          '小卡圖片 URL': record['小卡圖片 URL'] || '',
          '圖片狀態': record['圖片狀態'] || '未出圖',
        });
        await Promise.all(
          syncSiblingIds.map((pid) =>
            notionFetch(`/pages/${pid}`, {
              method: 'PATCH',
              body: JSON.stringify({ properties: imgProps }),
            })
          )
        );
      }

      return res.status(201).json({ record: parseNotionPage(created) });
    }

    // 3. 更新紀錄（支援「單筆編輯＋同卡面圖同步」與「團主對帳批次更新」）
    if (req.method === 'PATCH') {
      // 模式 A：批次更新物流／付款狀態
      if (Array.isArray(body.batchIds) && body.batchIds.length > 0) {
        const patchFields = {};
        if (body.shippingStatus) patchFields['物流狀態'] = body.shippingStatus;
        if (body.paymentStatus) patchFields['付款狀態'] = body.paymentStatus;

        const properties = buildNotionProperties(patchFields);
        const updatedPages = await Promise.all(
          body.batchIds.map((pid) =>
            notionFetch(`/pages/${pid}`, {
              method: 'PATCH',
              body: JSON.stringify({ properties }),
            })
          )
        );
        return res.status(200).json({
          updatedCount: updatedPages.length,
          records: updatedPages.map(parseNotionPage),
        });
      }

      // 模式 B：單筆更新（含同卡面其他團的圖片同步）
      const { id, record, syncSiblingIds = [] } = body;
      if (!id || !record) {
        return res.status(400).json({ error: '缺少要更新的頁面 id 或資料內容' });
      }

      const updated = await notionFetch(`/pages/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ properties: buildNotionProperties(record) }),
      });

      if (Array.isArray(syncSiblingIds) && syncSiblingIds.length > 0) {
        const imgProps = buildNotionProperties({
          '小卡圖片 URL': record['小卡圖片 URL'] || '',
          '圖片狀態': record['圖片狀態'] || '未出圖',
        });
        await Promise.all(
          syncSiblingIds
            .filter((pid) => pid !== id)
            .map((pid) =>
              notionFetch(`/pages/${pid}`, {
                method: 'PATCH',
                body: JSON.stringify({ properties: imgProps }),
              })
            )
        );
      }

      return res.status(200).json({ record: parseNotionPage(updated) });
    }

    // 4. 刪除（在 Notion 中為封存頁面）
    if (req.method === 'DELETE') {
      const pageId = req.query?.id || body.id;
      if (!pageId) {
        return res.status(400).json({ error: '缺少要刪除的頁面 id' });
      }

      await notionFetch(`/pages/${pageId}`, {
        method: 'PATCH',
        body: JSON.stringify({ archived: true }),
      });

      return res.status(200).json({ deletedId: pageId });
    }

    return res.status(405).json({ error: `不支援的方法：${req.method}` });
  } catch (err) {
    console.error('[Notion API Error]', err);
    return res.status(err.status || 500).json({
      error: err.message || '伺服器處理請求時發生錯誤',
    });
  }
}