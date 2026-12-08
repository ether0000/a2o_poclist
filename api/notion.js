/**
 * Vercel Serverless Function: /api/notion
 * -------------------------------------------------------------------------
 * 零外部套件依賴（使用 Node.js 18+ 內建 fetch 直接呼叫 Notion REST API）
 * 支援自動偵測 Notion 資料庫欄位型別（Text / Select / Status / Number / URL / Multi-select），
 * 匯入 CSV 後即使未手動調整欄位屬性，也能正常讀取與寫入。
 *
 * 支援的操作：
 * - GET    /api/notion            讀取整個 Notion 資料庫（自動處理分頁）
 * - POST   /api/notion            新增一筆跟團紀錄
 * - PATCH  /api/notion            更新單筆紀錄（支援同卡面圖片／發售時間／相同卡面備註同步）或批次更新物流／付款狀態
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
 * 取得目標資料庫目前的欄位結構（自動對應每個欄位的實際型別）
 */
async function getDatabaseSchema(databaseId) {
  const db = await notionFetch(`/databases/${databaseId}`, { method: 'GET' });
  return db.properties || {};
}

/**
 * 通用欄位讀取：不論該欄位在 Notion 是 title / rich_text / select / status / url / multi_select，都能正確取值
 */
function readPropAsString(prop) {
  if (!prop) return '';
  if (prop.title) return prop.title.map((t) => t.plain_text).join('');
  if (prop.rich_text) return prop.rich_text.map((t) => t.plain_text).join('');
  if (prop.select) return prop.select.name || '';
  if (prop.status) return prop.status.name || '';
  if (prop.multi_select) return prop.multi_select.map((m) => m.name).join(', ');
  if (prop.date) return prop.date.start || '';
  if (typeof prop.url === 'string') return prop.url;
  if (typeof prop.number === 'number') return String(prop.number);
  if (Array.isArray(prop.files) && prop.files.length > 0) {
    return prop.files[0]?.external?.url || prop.files[0]?.file?.url || '';
  }
  return '';
}

/**
 * 通用數字讀取：同時相容 Notion Number 欄位與存成文字的數字
 */
function readPropAsNumber(prop) {
  if (!prop) return '';
  if (typeof prop.number === 'number') return prop.number;
  const raw = readPropAsString(prop).replace(/[,\s]/g, '');
  if (raw === '') return '';
  const n = Number(raw);
  return Number.isNaN(n) ? '' : n;
}

/**
 * 讀取 Notion 欄位值並轉成前端使用的扁平格式
 */
function parseNotionPage(page) {
  const p = page.properties || {};
  const qty = readPropAsNumber(p['小卡張數']);

  return {
    id: page.id,
    '訂單名稱': readPropAsString(p['訂單名稱']),
    '通路': readPropAsString(p['通路']),
    '同批次團序': readPropAsString(p['同批次團序']) || '單團',
    '活動／批次': readPropAsString(p['活動／批次']) || '一般特典',
    '發售時間': readPropAsString(p['發售時間']),
    '相同卡面備註': readPropAsString(p['相同卡面備註']),
    '截止日期': readPropAsString(p['截止日期']),
    '成員': readPropAsString(p['成員']),
    '小卡張數': qty === '' ? 0 : qty,
    '配置類型': readPropAsString(p['配置類型']) || '單卡',
    '版本／品項明細': readPropAsString(p['版本／品項明細']),
    '購買途徑': readPropAsString(p['購買途徑']),
    '本體價格': readPropAsNumber(p['本體價格']),
    '本體價格(CNY)': readPropAsNumber(p['本體價格(CNY)']),
    '二補金額': readPropAsNumber(p['二補金額']),
    '二補金額(CNY)': readPropAsNumber(p['二補金額(CNY)']),
    '已收回金額': readPropAsNumber(p['已收回金額']),
    '付款狀態': readPropAsString(p['付款狀態']) || '已付本體(待二補)',
    '物流狀態': readPropAsString(p['物流狀態']) || '待出貨(韓/陸)',
    '小卡圖片 URL': readPropAsString(p['小卡圖片 URL']),
    '圖片狀態': readPropAsString(p['圖片狀態']) || '未出圖',
    '歸屬狀態': readPropAsString(p['歸屬狀態']) || '自留',
    '快速連結': readPropAsString(p['快速連結']),
    '備註': readPropAsString(p['備註']),
  };
}

/**
 * 依據 Notion 資料庫的實際欄位型別，動態組裝 properties 寫入物件
 */
function buildNotionProperties(payload, schemaProperties = {}) {
  const props = {};
  const urlFields = new Set(['小卡圖片 URL', '快速連結']);
  const numberFields = new Set(['小卡張數', '本體價格', '本體價格(CNY)', '二補金額', '二補金額(CNY)', '已收回金額']);

  const toNumberOrNull = (val) => {
    if (val === '' || val === null || val === undefined) return null;
    const n = Number(val);
    return Number.isNaN(n) ? null : n;
  };

  const sanitizeUrl = (val) => {
    let clean = String(val || '').trim();
    // 過濾掉未上傳至圖床的 Base64 字串，避免超過 Notion 字數上限
    if (!clean || clean.startsWith('data:image')) return '';
    if (!/^https?:\/\//i.test(clean)) {
      clean = `https://${clean}`;
    }
    return clean;
  };

  for (const [fieldName, rawVal] of Object.entries(payload)) {
    if (fieldName === 'id') continue;
    const schema = schemaProperties[fieldName];
    // 若資料庫中尚未建立該欄位，直接略過以避免報錯
    if (!schema || !schema.type) continue;

    const fieldType = schema.type;
    const isUrlField = urlFields.has(fieldName);
    const isNumberField = numberFields.has(fieldName);

    if (fieldType === 'title') {
      const content = String(rawVal ?? '').trim();
      props[fieldName] = { title: content ? [{ text: { content } }] : [] };
    } else if (fieldType === 'rich_text') {
      let content = '';
      if (isUrlField) {
        content = sanitizeUrl(rawVal);
      } else if (isNumberField) {
        const n = toNumberOrNull(rawVal);
        content = n === null ? '' : String(n);
      } else {
        content = String(rawVal ?? '').trim();
      }
      props[fieldName] = { rich_text: content ? [{ text: { content } }] : [] };
    } else if (fieldType === 'select') {
      const clean = String(rawVal ?? '').trim();
      props[fieldName] = clean ? { select: { name: clean } } : { select: null };
    } else if (fieldType === 'status') {
      const clean = String(rawVal ?? '').trim();
      if (clean) {
        props[fieldName] = { status: { name: clean } };
      }
    } else if (fieldType === 'multi_select') {
      const items = String(rawVal ?? '')
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((name) => ({ name }));
      props[fieldName] = { multi_select: items };
    } else if (fieldType === 'number') {
      const n = toNumberOrNull(rawVal);
      props[fieldName] = { number: fieldName === '小卡張數' ? (n ?? 0) : n };
    } else if (fieldType === 'date') {
      const cleanDate = String(rawVal ?? '').trim();
      props[fieldName] = cleanDate ? { date: { start: cleanDate } } : { date: null };
    } else if (fieldType === 'url') {
      const cleanUrl = sanitizeUrl(rawVal);
      props[fieldName] = { url: cleanUrl || null };
    }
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

    // 2. 新增單筆紀錄（自動偵測資料庫欄位型別，並支援同卡面圖片／發售時間／相同卡面備註同步）
    if (req.method === 'POST') {
      const { record, syncSiblingIds = [] } = body;
      if (!record || !record['訂單名稱']) {
        return res.status(400).json({ error: '缺少必要欄位：訂單名稱' });
      }

      const schemaProperties = await getDatabaseSchema(databaseId);
      const created = await notionFetch('/pages', {
        method: 'POST',
        body: JSON.stringify({
          parent: { database_id: databaseId },
          properties: buildNotionProperties(record, schemaProperties),
        }),
      });

      if (Array.isArray(syncSiblingIds) && syncSiblingIds.length > 0) {
        const sharedProps = buildNotionProperties(
          {
            '小卡圖片 URL': record['小卡圖片 URL'] || '',
            '圖片狀態': record['圖片狀態'] || '未出圖',
            '發售時間': record['發售時間'] || '',
            '相同卡面備註': record['相同卡面備註'] || '',
          },
          schemaProperties
        );
        if (Object.keys(sharedProps).length > 0) {
          await Promise.all(
            syncSiblingIds.map((pid) =>
              notionFetch(`/pages/${pid}`, {
                method: 'PATCH',
                body: JSON.stringify({ properties: sharedProps }),
              })
            )
          );
        }
      }

      return res.status(201).json({ record: parseNotionPage(created) });
    }

    // 3. 更新紀錄（支援「單筆編輯＋同卡面圖同步」與「團主對帳批次更新」）
    if (req.method === 'PATCH') {
      const schemaProperties = await getDatabaseSchema(databaseId);

      // 模式 A：批次更新物流／付款狀態
      if (Array.isArray(body.batchIds) && body.batchIds.length > 0) {
        const patchFields = {};
        if (body.shippingStatus) patchFields['物流狀態'] = body.shippingStatus;
        if (body.paymentStatus) patchFields['付款狀態'] = body.paymentStatus;

        const properties = buildNotionProperties(patchFields, schemaProperties);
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

      // 模式 B：單筆快速更新狀態（一鍵推進物流／付款進度）
      if (body.id && body.quickPatch && typeof body.quickPatch === 'object') {
        const properties = buildNotionProperties(body.quickPatch, schemaProperties);
        const updated = await notionFetch(`/pages/${body.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ properties }),
        });
        return res.status(200).json({ record: parseNotionPage(updated) });
      }

      // 模式 C：單筆完整更新（含同卡面其他團的圖片同步）
      const { id, record, syncSiblingIds = [] } = body;
      if (!id || !record) {
        return res.status(400).json({ error: '缺少要更新的頁面 id 或資料內容' });
      }

      const updated = await notionFetch(`/pages/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          properties: buildNotionProperties(record, schemaProperties),
        }),
      });

      if (Array.isArray(syncSiblingIds) && syncSiblingIds.length > 0) {
        const sharedProps = buildNotionProperties(
          {
            '小卡圖片 URL': record['小卡圖片 URL'] || '',
            '圖片狀態': record['圖片狀態'] || '未出圖',
            '發售時間': record['發售時間'] || '',
            '相同卡面備註': record['相同卡面備註'] || '',
          },
          schemaProperties
        );
        if (Object.keys(sharedProps).length > 0) {
          await Promise.all(
            syncSiblingIds
              .filter((pid) => pid !== id)
              .map((pid) =>
                notionFetch(`/pages/${pid}`, {
                  method: 'PATCH',
                  body: JSON.stringify({ properties: sharedProps }),
                })
              )
          );
        }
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
