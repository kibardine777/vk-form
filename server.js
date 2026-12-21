const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const nodemailer = require('nodemailer');

const app = express();
// Хранилище таймеров для "Ловца лидов"
const abandonedTimers = new Map();
const port = process.env.PORT || 3000;

app.use(express.json({ limit: '10mb' }));
app.use(cors());
app.use(express.static(path.join(__dirname, '/')));

// ==========================================
// 1. Подключение к базе данных PostgreSQL
// ==========================================
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: {
        rejectUnauthorized: false // Включаем обязательное шифрование для публичного IP
    }
});

// ==========================================
// Настройка почты (Яндекс)
// ==========================================
const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.yandex.ru',
    port: process.env.SMTP_PORT || 465, // Снова читаем порт из твоих переменных
    secure: true, // Обязательно true для порта 465
    auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
    }
});

// Защита от падения сервера при кратковременных обрывах связи
pool.on('error', (err) => {
    console.error('Ошибка фонового соединения с БД:', err);
});

pool.query(`
    CREATE TABLE IF NOT EXISTS forms (
        vk_group_id VARCHAR(255) PRIMARY KEY,
        fields JSONB,
        launch_params TEXT
    )
`).then(() => console.log('Таблица forms готова к работе'))
  .catch(err => console.error('Ошибка создания таблицы:', err));

pool.query(`
    CREATE TABLE IF NOT EXISTS abandoned_leads (
        id SERIAL PRIMARY KEY,
        vk_group_id VARCHAR(255),
        form_id VARCHAR(255),
        client_id VARCHAR(255),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
`).then(() => console.log('Таблица abandoned_leads готова к работе'))
  .catch(err => console.error('Ошибка создания таблицы abandoned_leads:', err));

pool.query(`
    CREATE TABLE IF NOT EXISTS lead_rate_limits (
        vk_group_id VARCHAR(255),
        form_id VARCHAR(255),
        client_id VARCHAR(255),
        last_submit_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (vk_group_id, form_id, client_id)
    )
`).then(() => console.log('Таблица lead_rate_limits готова к работе'))
  .catch(err => console.error('Ошибка создания таблицы lead_rate_limits:', err));


// ==========================================
// 2. Подключение к S3 Хранилищу (Timeweb)
// ==========================================
const s3 = new S3Client({
    region: 'ru-1', 
    endpoint: 'https://s3.twcstorage.ru',
    credentials: {
        accessKeyId: process.env.S3_ACCESS_KEY,
        secretAccessKey: process.env.S3_SECRET_KEY
    },
    forcePathStyle: true
});
const BUCKET_NAME = 'vk-forms-images';

// ==========================================
// ФОНОВАЯ ОБРАБОТКА ИНТЕГРАЦИЙ (CRM, Мессенджеры, Webhook)
// ==========================================
async function processIntegrations(leadData, formTitle, clientId, integrations) {
    if (!integrations) return; // Если интеграций нет, просто выходим

    // Формируем красивый текстовый шаблон для мессенджеров
    let textMessage = `🔔 НОВАЯ ЗАЯВКА!\nФорма: ${formTitle || 'Заявка'}\n\n`;
    if (clientId) textMessage += `👤 Отправитель: https://vk.com/id${clientId}\n\n`;
    for (let [key, value] of Object.entries(leadData)) {
        textMessage += `🔸 ${key}: ${value}\n`;
    }

    // 1. Webhook (Универсальная отправка)
    if (integrations.webhook && integrations.webhook.enabled && integrations.webhook.target_url) {
        fetch(integrations.webhook.target_url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                form_title: formTitle,
                client_id: clientId,
                name: leadData['Имя'] || '',
                last_name: leadData['Фамилия'] || '',
                phone: leadData['Телефон'] || '',
                data: leadData
            })
        }).catch(e => console.error('Ошибка Webhook:', e));
    }

    // 2. Telegram
    if (integrations.telegram && integrations.telegram.enabled && integrations.telegram.chat_id) {
        const tgToken = process.env.TG_BOT_TOKEN; 
        const tgUrl = `https://api.telegram.org/bot${tgToken}/sendMessage`;
        fetch(tgUrl, {
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
                'Accept': 'application/json'
            },
            body: JSON.stringify({ chat_id: String(integrations.telegram.chat_id), text: textMessage })
        })
        .then(async res => {
            if (!res.ok) console.error('Telegram API отказал:', res.status, await res.text());
        })
        .catch(e => console.error('Ошибка сети Telegram:', e));
    }

    // 3. Макс (Мессенджер)
    if (integrations.max && integrations.max.enabled && integrations.max.chat_id) {
        const maxToken = process.env.MAX_BOT_TOKEN; 
        const maxUrl = `https://platform-api2.max.ru/messages`; 
        console.log('Отправляю в Макс:', JSON.stringify({ chat_id: integrations.max.chat_id, text: textMessage }));
        fetch(maxUrl, {
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json',
                'Authorization': maxToken 
            },
            body: JSON.stringify({ 
                // Убрали принудительное Number(), отдаем как текст
                chat_id: integrations.max.chat_id, 
                text: textMessage 
            })
        })
        .then(async res => {
            const body = await res.text();

            console.log('====================');
            console.log('MAX STATUS:', res.status);
            console.log('MAX BODY:', body);
            console.log('====================');

            if (!res.ok) {
                console.error('Макс API отказал:', res.status);
                console.error(body);
            }
        })
        .catch(e => console.error('Ошибка сети Макс:', e));
    }

    // 4. Битрикс24 (Лид или Сделка + Контакт + Комментарий в ленту)
    if (integrations.bitrix24 && integrations.bitrix24.enabled && integrations.bitrix24.webhook_url) {
        (async () => {
            try {
                let b24Base = integrations.bitrix24.webhook_url.trim();
                if (!b24Base.endsWith('/')) b24Base += '/';

                const entityType = integrations.bitrix24.entity_type || 'lead';
                const clientName = leadData['Имя'] || 'Клиент ВК';
                const clientLastName = leadData['Фамилия'] || '';
                const clientPhone = leadData['Телефон'] || '';
                let entityId = null;

                if (entityType === 'deal') {
                    // 1. Создаем Контакт
                    const contactRes = await fetch(b24Base + 'crm.contact.add.json', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            fields: {
                                NAME: clientName,
                                LAST_NAME: clientLastName,
                                PHONE: [{ "VALUE": clientPhone, "VALUE_TYPE": "WORK" }]
                            }
                        })
                    });
                    const contactData = await contactRes.json();
                    const contactId = contactData.result;

                    // 2. Создаем Сделку и привязываем к ней Контакт
                    const dealRes = await fetch(b24Base + 'crm.deal.add.json', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            fields: {
                                TITLE: `Заявка: ${formTitle}`,
                                CONTACT_ID: contactId || undefined,
                                COMMENTS: textMessage
                            }
                        })
                    });
                    const dealData = await dealRes.json();
                    entityId = dealData.result;
                } else {
                    // Классический режим: создаем Лид
                    const leadRes = await fetch(b24Base + 'crm.lead.add.json', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            fields: {
                                TITLE: `Заявка: ${formTitle}`,
                                NAME: clientName,
                                LAST_NAME: clientLastName,
                                PHONE: [{ "VALUE": clientPhone, "VALUE_TYPE": "WORK" }],
                                COMMENTS: textMessage
                            }
                        })
                    });
                    const leadResData = await leadRes.json();
                    entityId = leadResData.result;
                }

                // 3. Дублируем весь текст заявки в правую ленту (Таймлайн)
                if (entityId) {
                    await fetch(b24Base + 'crm.timeline.comment.add.json', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            fields: {
                                ENTITY_ID: entityId,
                                ENTITY_TYPE: entityType,
                                COMMENT: textMessage
                            }
                        })
                    });
                }
            } catch (e) {
                console.error('Ошибка Битрикс24:', e);
            }
        })();
    }


    // 5. amoCRM (Комплексное создание сделки + контакта)
    if (integrations.amocrm && integrations.amocrm.enabled && integrations.amocrm.subdomain && integrations.amocrm.access_token) {
        const amoUrl = `https://${integrations.amocrm.subdomain}.amocrm.ru/api/v4/leads/complex`;
        fetch(amoUrl, {
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${integrations.amocrm.access_token}`
            },
            body: JSON.stringify([{
                name: `Заявка: ${formTitle}`,
                _embedded: {
                    contacts: [{
                        first_name: leadData['Имя'] || 'Клиент ВК',
                        last_name: leadData['Фамилия'] || '',
                        custom_fields_values: [{
                            field_code: 'PHONE',
                            values: [{ value: leadData['Телефон'] || '' }]
                        }]
                    }]
                }
            }])
        }).catch(e => console.error('Ошибка amoCRM:', e));
    }
}

// ==========================================
// РОУТЫ ПРИЛОЖЕНИЯ
// ==========================================

// Загрузка настроек формы
// СТАЛО:
app.all('/api/load', async (req, res) => {
    const gid = req.query.gid || req.body.gid;
    // Сервер сначала ищет подпись в заголовках, затем в URL, затем в теле
    const launch_params = req.headers['x-launch-params'] || req.query.launch_params || req.body.launch_params;
    
    if (!gid) return res.status(400).json({ error: 'No vk_group_id' });

    try {
        const result = await pool.query('SELECT * FROM forms WHERE vk_group_id = $1', [gid]);
        if (result.rows.length === 0) {
            return res.status(200).json({ fields: [] });
        }
        const row = result.rows[0];

        if (row.is_pro && row.pro_expires_at && new Date(row.pro_expires_at) < new Date()) {
            row.is_pro = false;
        }

        // === БЛОКИРОВКА УТЕЧКИ ТОКЕНА ===
        let isAdmin = false;
        if (launch_params) {
            const urlParams = new URLSearchParams(launch_params);
            const role = urlParams.get('vk_viewer_group_role');
            const isOwner = urlParams.get('vk_viewer_id') === '52069477';
            if (role === 'admin' || role === 'editor' || isOwner) isAdmin = true;
        }

        // Если зашел обычный клиент — вырезаем токен группы из ответа!
        if (!isAdmin && row.fields) {
            row.fields = row.fields.map(f => {
                const safeForm = { ...f };
                delete safeForm.group_token;
                return safeForm;
            });
        }

// Подгружаем статистику по формам только для админов
        if (isAdmin) {
            const leadsStats = await pool.query(
                'SELECT form_id, COUNT(*)::int AS cnt FROM leads WHERE vk_group_id = $1 GROUP BY form_id',
                [gid]
            );
            const abandonedStats = await pool.query(
                'SELECT form_id, COUNT(*)::int AS cnt FROM abandoned_leads WHERE vk_group_id = $1 GROUP BY form_id',
                [gid]
            );

            const stats = {};
            leadsStats.rows.forEach(r => {
                if (!stats[r.form_id]) stats[r.form_id] = { leads: 0, abandoned: 0 };
                stats[r.form_id].leads = r.cnt;
            });
            abandonedStats.rows.forEach(r => {
                if (!stats[r.form_id]) stats[r.form_id] = { leads: 0, abandoned: 0 };
                stats[r.form_id].abandoned = r.cnt;
            });
            row.stats = stats;
        }
        
        return res.status(200).json(row);
    } catch (err) {
        console.error('Ошибка загрузки:', err);
        res.status(500).json({ error: 'DB Error' });
    }
});

// Сохранение настроек формы
app.post('/api/save', async (req, res) => {
    const { vk_group_id, fields, launch_params } = req.body;
    if (!vk_group_id || !launch_params) return res.status(400).json({ error: 'No data' });

    try {
        const secret = process.env.VK_APP_SECRET; 
        const urlParams = new URLSearchParams(launch_params);
        const sign = urlParams.get('sign');
        
        const queryParams = [];
        for (const [key, value] of urlParams.entries()) {
            if (key.startsWith('vk_')) queryParams.push({ key, value });
        }
        
        const queryString = queryParams
            .sort((a, b) => a.key.localeCompare(b.key))
            .map(({ key, value }) => `${key}=${encodeURIComponent(value)}`)
            .join('&');
            
        const paramsHash = crypto
            .createHmac('sha256', secret)
            .update(queryString)
            .digest('base64')
            .replace(/\+/g, '-')
            .replace(/\//g, '_')
            .replace(/=$/, '');
            
        if (paramsHash !== sign) {
            return res.status(403).json({ error: 'Взлом! Неверная подпись ВК.' });
        }

        const signedGroupId = urlParams.get('vk_group_id');
        if (String(vk_group_id) !== String(signedGroupId)) {
            return res.status(403).json({ error: 'IDOR Атака! Попытка подмены ID группы.' });
        }

        const role = urlParams.get('vk_viewer_group_role');
        const isOwner = urlParams.get('vk_viewer_id') === '52069477';
        if (role !== 'admin' && role !== 'editor' && !isOwner) {
            return res.status(403).json({ error: 'Нет прав администратора сообщества' });
        }

        // === НОВЫЙ БЛОК: ПРОВЕРКА ЛИМИТОВ И ВРЕМЕНИ PRO ===
        const checkPro = await pool.query('SELECT is_pro, pro_expires_at FROM forms WHERE vk_group_id = $1', [signedGroupId]);
        let isPro = false;
        
        if (checkPro.rows.length > 0) {
            const row = checkPro.rows[0];
            // PRO активен, если стоит галочка И (время не указано ИЛИ оно еще не вышло)
            if (row.is_pro && (!row.pro_expires_at || new Date(row.pro_expires_at) > new Date())) {
                isPro = true;
            }
        }

        if (!isPro && fields.length > 2) {
            return res.status(403).json({ error: 'На бесплатном тарифе можно создать только 2 формы. Выберите тариф PRO.' });
        }
        // === КОНЕЦ НОВОГО БЛОКА ===

        const query = `
            INSERT INTO forms (vk_group_id, fields, launch_params)
            VALUES ($1, $2, $3)
            ON CONFLICT (vk_group_id)
            DO UPDATE SET fields = EXCLUDED.fields, launch_params = EXCLUDED.launch_params
        `;
        await pool.query(query, [signedGroupId, JSON.stringify(fields), launch_params]);

        return res.status(200).json({ success: true });
    } catch (err) {
        console.error('Ошибка сохранения:', err);
        res.status(500).json({ error: 'DB Error' });
    }
});

// Загрузка картинок через кнопку
app.post('/api/upload', async (req, res) => {
    const { fileData } = req.body;
    if (!fileData) return res.status(400).json({ error: 'No file' });

    try {
        const base64Data = fileData.replace(/^data:image\/\w+;base64,/, "");
        const buffer = Buffer.from(base64Data, 'base64');
        
        const uniqueName = `cover-${Date.now()}-${Math.floor(Math.random() * 1000)}.jpg`;

        const command = new PutObjectCommand({
            Bucket: BUCKET_NAME,
            Key: uniqueName,
            Body: buffer,
            ContentType: 'image/jpeg'
        });

        await s3.send(command);

        // Формируем публичную ссылку для сохранения
        const publicUrl = `https://s3.twcstorage.ru/${BUCKET_NAME}/${uniqueName}`;
        return res.status(200).json({ url: publicUrl });
    } catch (err) {
        console.error('Ошибка загрузки в S3:', err);
        res.status(500).json({ error: 'Upload Error' });
    }
});

// ==========================================
// ВЫГРУЗКА И СОХРАНЕНИЕ ЗАЯВОК (CRM)
// ==========================================

// 1. Тихое сохранение новой заявки в базу, отмена таймера и отправка писем
app.post('/api/submit-lead', async (req, res) => {
    const { vk_group_id, form_id, client_id, data, launch_params, notify_emails, form_title, integrations, is_test } = req.body;
    if (!vk_group_id || !form_id || !data || !launch_params) return res.status(400).json({ error: 'Bad data' });
    
    try {
        // Защита от спам-ботов
        const urlParams = new URLSearchParams(launch_params);
        const secret = process.env.VK_APP_SECRET;
        const sign = urlParams.get('sign');
        const queryParams = [];
        for (const [key, value] of urlParams.entries()) {
            if (key.startsWith('vk_')) queryParams.push({ key, value });
        }
        const queryString = queryParams.sort((a, b) => a.key.localeCompare(b.key)).map(({ key, value }) => `${key}=${encodeURIComponent(value)}`).join('&');
        const paramsHash = crypto.createHmac('sha256', secret).update(queryString).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=$/, '');

        if (paramsHash !== sign) {
            return res.status(403).json({ error: 'Неверная подпись ВК' });
        }

        // === Проверка активности формы (лимит бесплатного тарифа) ===
        const formCheck = await pool.query('SELECT fields, is_pro, pro_expires_at FROM forms WHERE vk_group_id = $1', [vk_group_id]);
        if (formCheck.rows.length > 0) {
            const row = formCheck.rows[0];
            const isPro = row.is_pro && (!row.pro_expires_at || new Date(row.pro_expires_at) > new Date());
            
            if (!isPro && Array.isArray(row.fields)) {
                const targetIndex = row.fields.findIndex(f => f.form_id === form_id);
                // Если форма найдена и она 3-я или дальше по списку (индекс >= 2) — отклоняем
                if (targetIndex >= 2) {
                    return res.status(403).json({ error: 'Форма заблокирована. Требуется PRO тариф.' });
                }
            }
        }
        
        // Отменяем таймер Ловца лидов
        if (client_id) {
            const timerKey = `${vk_group_id}_${form_id}_${client_id}`;
            if (abandonedTimers.has(timerKey)) {
                clearTimeout(abandonedTimers.get(timerKey));
                abandonedTimers.delete(timerKey);
            }
        }

                // Проверяем, является ли запрос тестовым (разрешаем только админам)
        const role = urlParams.get('vk_viewer_group_role');
        const isOwner = urlParams.get('vk_viewer_id') === '52069477' || urlParams.get('vk_user_id') === '52069477';
        const isValidTest = Boolean(is_test && (role === 'admin' || role === 'editor' || isOwner));

        // === ЗАЩИТА ОТ СПАМА И ДУБЛЕЙ ===
        const signedUserId = urlParams.get('vk_user_id') || client_id;
            const isGroupPro = formCheck.rows.length > 0 && formCheck.rows[0].is_pro && (!formCheck.rows[0].pro_expires_at || new Date(formCheck.rows[0].pro_expires_at) > new Date());
        if (!isValidTest && isGroupPro && signedUserId && Array.isArray(formCheck.rows[0].fields)) {

            const targetForm = formCheck.rows[0].fields.find(f => f.form_id === form_id);
            if (targetForm && targetForm.anti_spam_enabled) {
                const period = targetForm.anti_spam_period || '24h';
                const limitCheck = await pool.query(
                    'SELECT last_submit_at FROM lead_rate_limits WHERE vk_group_id = $1 AND form_id = $2 AND client_id = $3',
                    [vk_group_id, form_id, String(signedUserId)]
                );

                if (limitCheck.rows.length > 0) {
                    const lastSubmit = new Date(limitCheck.rows[0].last_submit_at);
                    const hoursPassed = (Date.now() - lastSubmit.getTime()) / (1000 * 60 * 60);

                    if (period === 'forever') {
                        return res.status(429).json({ error: 'Вы уже отправляли заявку по этой форме.' });
                    }
                    if (period === '1h' && hoursPassed < 1) {
                        return res.status(429).json({ error: 'Вы недавно уже оставляли заявку. Повторить можно через час.' });
                    }
                    if (period === '24h' && hoursPassed < 24) {
                        return res.status(429).json({ error: 'Вы уже оставляли заявку сегодня. Повторная отправка доступна через 24 часа.' });
                    }
                }
            }
        }

        // Сохраняем в базу для Excel ТОЛЬКО реальные заявки
        if (!isValidTest) {
            await pool.query(
                'INSERT INTO leads (vk_group_id, form_id, data) VALUES ($1, $2, $3)',
                [vk_group_id, form_id, JSON.stringify(data)]
            );

            // Фиксируем время последней отправки для защиты от дублей
            if (signedUserId) {
                await pool.query(`
                    INSERT INTO lead_rate_limits (vk_group_id, form_id, client_id, last_submit_at)
                    VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
                    ON CONFLICT (vk_group_id, form_id, client_id)
                    DO UPDATE SET last_submit_at = CURRENT_TIMESTAMP
                `, [vk_group_id, form_id, String(signedUserId)]);
            }
        }


        // === ОТПРАВКА НА ПОЧТУ ===
        if (notify_emails) {
            const emails = notify_emails.split(',').map(e => e.trim()).filter(e => e);
            if (emails.length > 0) {
                const testPrefix = isValidTest ? '🧪 [ТЕСТ] ' : '';
                let emailText = `${testPrefix}🔔 НОВАЯ ЗАЯВКА!\nФорма: ${form_title || 'Заявка'}\n\n`;
                if (client_id) {
                    emailText += `👤 Отправитель: https://vk.com/id${client_id}\n\n`;
                }
                for (let [key, value] of Object.entries(data)) {
                    emailText += `🔸 ${key}: ${value}\n`;
                }

                for (let email of emails) {
                    transporter.sendMail({
                        from: process.env.SMTP_USER,
                        to: email,
                        subject: `${testPrefix}Лид: ${form_title || 'Заявка'}`,
                        text: emailText
                    }).catch(err => console.error(`Ошибка отправки письма на ${email}:`, err));
                }
            }
        }

        processIntegrations(data, form_title, client_id, integrations);
        
        res.status(200).json({ success: true });
    } catch (err) {
        console.error('Ошибка сохранения лида:', err);
        res.status(500).json({ error: 'DB Error' });
    }
});

// === НОВЫЙ РОУТ: Запуск таймера при открытии формы ===
app.post('/api/track-open', (req, res) => { 
    const { vk_group_id, form_id, form_name, client_id, admin_ids, launch_params } = req.body;
    if (!admin_ids || !client_id || !launch_params) return res.status(200).json({ status: 'skip' });

    // Проверка подписи от спамеров
    const urlParams = new URLSearchParams(launch_params);
    const secret = process.env.VK_APP_SECRET;
    const sign = urlParams.get('sign');
    const queryParams = [];
    for (const [key, value] of urlParams.entries()) {
        if (key.startsWith('vk_')) queryParams.push({ key, value });
    }
    const queryString = queryParams.sort((a, b) => a.key.localeCompare(b.key)).map(({ key, value }) => `${key}=${encodeURIComponent(value)}`).join('&');
    const paramsHash = crypto.createHmac('sha256', secret).update(queryString).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=$/, '');
    if (paramsHash !== sign) return res.status(200).json({ status: 'skip' });

    const timerKey = `${vk_group_id}_${form_id}_${client_id}`;

    if (!abandonedTimers.has(timerKey)) {
        const timer = setTimeout(async () => {
            try {
                // Записываем упущенного лида в БД для статистики
                await pool.query(
                    'INSERT INTO abandoned_leads (vk_group_id, form_id, client_id) VALUES ($1, $2, $3)',
                    [vk_group_id, form_id, String(client_id)]
                );
                // ДОСТАЕМ ТОКЕН НАПРЯМУЮ ИЗ БД
                const dbRes = await pool.query('SELECT fields FROM forms WHERE vk_group_id = $1', [vk_group_id]);
                if (dbRes.rows.length === 0) return;
                let token = null;
                for (let f of dbRes.rows[0].fields) {
                    if (f.group_token) { token = f.group_token; break; }
                }
                if (!token) return; 

                const message = `🧲 Ловец упущенных лидов!\n\nПользователь @id${client_id} открыл вашу форму «${form_name}» более 10 минут назад, но так и не отправил заявку.\n\nВозможно, у него остались вопросы. Вы можете написать ему первыми и помочь с выбором!`;

                const idsArray = admin_ids.split(',').map(id => id.trim()).filter(id => id);
                for (const adminId of idsArray) {
                    const url = `https://api.vk.com/method/messages.send?user_id=${adminId}&message=${encodeURIComponent(message)}&random_id=${Math.floor(Math.random() * 1000000)}&v=5.131&access_token=${token}`;
                    await fetch(url);
                }
            } catch (e) { console.error('Ошибка отправки ловца:', e); }

            abandonedTimers.delete(timerKey);
        }, 10 * 60 * 1000);

        abandonedTimers.set(timerKey, timer);
    }
    res.status(200).json({ success: true });
});

// 2. Скачивание заявок в CSV (Только для PRO + Защита)
app.all('/api/export-leads', async (req, res) => {
    const gid = req.query.gid || req.body.gid;
    const form_id = req.query.form_id || req.body.form_id;
    const launch_params = req.headers['x-launch-params'] || req.query.launch_params || req.body.launch_params;

    try {
        // Проверка подписи: скачивать может только администратор группы
        if (!launch_params) return res.status(403).json({ error: 'Нет подписи' });
        const urlParams = new URLSearchParams(launch_params);
        const secret = process.env.VK_APP_SECRET;
        const sign = urlParams.get('sign');
        const queryParams = [];
        for (const [key, value] of urlParams.entries()) {
            if (key.startsWith('vk_')) queryParams.push({ key, value });
        }
        const queryString = queryParams.sort((a, b) => a.key.localeCompare(b.key)).map(({ key, value }) => `${key}=${encodeURIComponent(value)}`).join('&');
        const paramsHash = crypto.createHmac('sha256', secret).update(queryString).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=$/, '');

        if (paramsHash !== sign) return res.status(403).json({ error: 'Неверная подпись' });

        const role = urlParams.get('vk_viewer_group_role');
        const isOwner = urlParams.get('vk_viewer_id') === '52069477';
        if (role !== 'admin' && role !== 'editor' && !isOwner) {
            return res.status(403).json({ error: 'Нет прав' });
        }

        // Проверка тарифа PRO (серверная защита)
        const checkPro = await pool.query('SELECT is_pro, pro_expires_at FROM forms WHERE vk_group_id = $1', [gid]);
        let isPro = false;
        if (checkPro.rows.length > 0) {
            const row = checkPro.rows[0];
            if (row.is_pro && (!row.pro_expires_at || new Date(row.pro_expires_at) > new Date())) {
                isPro = true;
            }
        }

        if (!isPro) {
            return res.status(403).json({ error: 'Выгрузка доступна только на тарифе PRO.' });
        }

        // Достаем все заявки конкретной формы
        const leads = await pool.query('SELECT data, created_at FROM leads WHERE vk_group_id = $1 AND form_id = $2 ORDER BY created_at DESC', [gid, form_id]);

        if (leads.rows.length === 0) {
            return res.status(404).json({ error: 'В этой форме еще нет заявок.' });
        }

        let allKeys = new Set();
        leads.rows.forEach(row => {
            Object.keys(row.data).forEach(k => allKeys.add(k));
        });

        // Фиксируем порядок базовых колонок: Имя -> Фамилия -> Телефон -> остальные вопросы
        const priorityKeys = ['Имя', 'Фамилия', 'Телефон'].filter(k => allKeys.has(k));
        const otherKeys = Array.from(allKeys).filter(k => !priorityKeys.includes(k));
        const orderedKeys = [...priorityKeys, ...otherKeys];
        
        const headers = ['Дата', ...orderedKeys];
        
        let csvContent = '\uFEFF'; 
        csvContent += headers.map(h => `"${h}"`).join(';') + '\n';

        leads.rows.forEach(row => {
            const dateObj = new Date(row.created_at);
            const dateStr = dateObj.toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }); 
            
            const rowData = [dateStr];
            orderedKeys.forEach(key => {
                let val = row.data[key] || '';
                val = String(val).replace(/"/g, '""'); 
                
                // ЗАЩИТА ОТ CSV-ИНЪЕКЦИЙ (Блокируем исполняемый код в Excel)
                if (/^[=+\-@\t\r]/.test(val)) {
                    val = "'" + val;
                }
                
                rowData.push(`"${val}"`);
            });
            csvContent += rowData.join(';') + '\n';
        });

        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="leads_${form_id}.csv"`);
        res.send(csvContent);

    } catch (err) {
        console.error('Ошибка выгрузки:', err);
        res.status(500).json({ error: 'Server Error' });
    }
});

// Отправка сообщений в личку ВК
app.post('/api/vk-message', async (req, res) => {
    const { vk_group_id, admin_id, text, launch_params } = req.body;
    
    try {
        // 1. Проверяем подпись (чтобы боты не отправляли спам от имени твоей группы)
        if (!launch_params) return res.status(403).json({ error: 'Нет подписи' });
        const urlParams = new URLSearchParams(launch_params);
        const secret = process.env.VK_APP_SECRET;
        const sign = urlParams.get('sign');
        const queryParams = [];
        for (const [key, value] of urlParams.entries()) {
            if (key.startsWith('vk_')) queryParams.push({ key, value });
        }
        const queryString = queryParams.sort((a, b) => a.key.localeCompare(b.key)).map(({ key, value }) => `${key}=${encodeURIComponent(value)}`).join('&');
        const paramsHash = crypto.createHmac('sha256', secret).update(queryString).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=$/, '');
        if (paramsHash !== sign) return res.status(403).json({ error: 'Неверная подпись' });

        // 2. Достаем токен безопасно из базы данных
        const dbRes = await pool.query('SELECT fields FROM forms WHERE vk_group_id = $1', [vk_group_id]);
        if (dbRes.rows.length === 0) return res.status(404).json({error: 'Form not found'});

        let token = null;
        for (let f of dbRes.rows[0].fields) {
            if (f.group_token) { token = f.group_token; break; }
        }
        if (!token) return res.status(400).json({error: 'No token in DB'});

        // 3. Отправляем сообщение
        const response = await fetch('https://api.vk.com/method/messages.send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                access_token: token,
                user_id: admin_id,
                message: text,
                random_id: Math.floor(Math.random() * 1000000),
                v: '5.131'
            })
        });
        const result = await response.json();
        return res.status(200).json(result);
    } catch (err) {
        console.error('Ошибка ВК:', err);
        res.status(500).json({ error: 'VK API Error' });
    }
});

// Отправка выигрыша Колеса Фортуны в Webhook
app.post('/api/roulette-webhook', async (req, res) => {
    const { form_title, client_id, prize, webhook_url, launch_params } = req.body;
    if (!webhook_url || !prize || !launch_params) return res.status(200).json({ status: 'skip' });

    try {
        const urlParams = new URLSearchParams(launch_params);
        const secret = process.env.VK_APP_SECRET;
        const sign = urlParams.get('sign');
        const queryParams = [];
        for (const [key, value] of urlParams.entries()) {
            if (key.startsWith('vk_')) queryParams.push({ key, value });
        }
        const queryString = queryParams.sort((a, b) => a.key.localeCompare(b.key)).map(({ key, value }) => `${key}=${encodeURIComponent(value)}`).join('&');
        const paramsHash = crypto.createHmac('sha256', secret).update(queryString).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=$/, '');
        if (paramsHash !== sign) return res.status(403).json({ error: 'Неверная подпись' });

        fetch(webhook_url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                event: 'roulette_win',
                form_title: form_title || 'Заявка',
                client_id: client_id || '',
                prize: prize
            })
        }).catch(e => console.error('Ошибка Webhook Колеса:', e));

        res.status(200).json({ success: true });
    } catch (err) {
        console.error('Ошибка /api/roulette-webhook:', err);
        res.status(500).json({ error: 'Server Error' });
    }
});

// ==========================================
// ПЛАТЕЖНАЯ СИСТЕМА (ЮKassa)
// ==========================================
app.post('/api/pay', async (req, res) => {
    const { launch_params, plan } = req.body;
    const urlParams = new URLSearchParams(launch_params);
    const vk_group_id = urlParams.get('vk_group_id');
    const vk_app_id = urlParams.get('vk_app_id');

    let amount = '249.00';
    let description = 'PRO-тариф (1 месяц): до 10 форм';
    
    if (plan === '3months') {
        amount = '669.00';
        description = 'PRO-тариф (3 месяца): до 10 форм';
    } else if (plan === '1year') {
        amount = '2399.00';
        description = 'PRO-тариф (1 год): до 10 форм';
    }

    const auth = Buffer.from(`${process.env.YOOKASSA_SHOP_ID}:${process.env.YOOKASSA_SECRET_KEY}`).toString('base64');
    const idempotenceKey = crypto.randomUUID();

    try {
        const response = await fetch('https://api.yookassa.ru/v3/payments', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Basic ${auth}`,
                'Idempotence-Key': idempotenceKey
            },
            body: JSON.stringify({
                amount: { value: amount, currency: 'RUB' },
                capture: true,
                confirmation: { type: 'redirect', return_url: `https://vk.com/app${vk_app_id}_-${vk_group_id}` },
                description: description,
                metadata: { vk_group_id: vk_group_id, plan: plan }
            })
        });
        
        const data = await response.json();
        res.json({ url: data.confirmation.confirmation_url });
    } catch (err) {
        console.error('Ошибка платежа:', err);
        res.status(500).json({ error: 'Payment error' });
    }
});

app.post('/api/webhook', async (req, res) => {
    const event = req.body;
    if (event.event === 'payment.succeeded') {
        const vk_group_id = event.object.metadata.vk_group_id;
        const plan = event.object.metadata.plan; // Узнаем, какой тариф оплатили
        
        // Определяем, сколько времени добавлять
        let interval = '1 month';
        if (plan === '3months') interval = '3 months';
        if (plan === '1year') interval = '1 year';

        try {
            const query = `
                INSERT INTO forms (vk_group_id, fields, is_pro, pro_expires_at)
                VALUES ($1, '[]'::jsonb, true, CURRENT_TIMESTAMP + INTERVAL '${interval}')
                ON CONFLICT (vk_group_id)
                DO UPDATE SET is_pro = true,
                    pro_expires_at = CASE 
                        WHEN forms.pro_expires_at > CURRENT_TIMESTAMP THEN forms.pro_expires_at + INTERVAL '${interval}'
                        ELSE CURRENT_TIMESTAMP + INTERVAL '${interval}'
                    END
            `;
            await pool.query(query, [vk_group_id]);
            console.log(`✅ Группа ${vk_group_id} купила PRO на ${interval}`);
        } catch (err) { 
            console.error('Ошибка БД при обновлении статуса:', err); 
        }
    }
    res.status(200).send('OK');
});

app.get('/api/test-cron', async (req, res) => {
    try {
        const expiring = await pool.query(`
            SELECT vk_group_id, pro_expires_at, fields 
            FROM forms 
            WHERE is_pro = true 
            AND pro_expires_at > CURRENT_DATE 
            AND pro_expires_at <= CURRENT_DATE + INTERVAL '3 days'
        `);

        let results = [];

        for (const row of expiring.rows) {
            const adminIds = row.fields[0]?.admin_vk_ids;
            if (!adminIds) continue;

            let token = null;
            for (let f of row.fields) {
                if (f.group_token) { token = f.group_token; break; }
            }
            if (!token) continue;

            const msg = `⚠️ Внимание! Ваш тариф PRO истекает через 3 дня или раньше. Успейте продлить, чтобы не потерять доступ к премиум-функциям!`;
            
            const ids = adminIds.split(',').map(id => id.trim());
            for (const id of ids) {
                // Переделали на правильный POST-запрос
                const response = await fetch('https://api.vk.com/method/messages.send', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: new URLSearchParams({
                        access_token: token,
                        user_id: id,
                        message: msg,
                        random_id: Math.floor(Math.random() * 1000000),
                        v: '5.131'
                    })
                });
                
                // Читаем ответ от ВК
                const data = await response.json();
                results.push({ 
                    group_id: row.vk_group_id, 
                    admin_id: id, 
                    vk_api_response: data 
                });
            }
        }
        
        // Выводим результат прямо на экран
        res.status(200).json({ status: 'Проверка выполнена', details: results });
    } catch (e) { 
        console.error('Ошибка ручного теста:', e); 
        res.status(500).send('Ошибка при выполнении');
    }
});

app.get('*', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// Фоновая проверка PRO-тарифов раз в сутки
setInterval(async () => {
    try {
        const expiring = await pool.query(`
            SELECT vk_group_id, pro_expires_at, fields 
            FROM forms 
            WHERE is_pro = true 
            AND pro_expires_at > CURRENT_DATE 
            AND pro_expires_at <= CURRENT_DATE + INTERVAL '3 days'
        `);

        for (const row of expiring.rows) {
            const adminIds = row.fields[0]?.admin_vk_ids;
            if (!adminIds) continue;

            let token = null;
            for (let f of row.fields) {
                if (f.group_token) { token = f.group_token; break; }
            }
            if (!token) continue;

            const msg = `⚠️ Внимание! Ваш тариф PRO истекает через 3 дня или раньше. Успейте продлить, чтобы не потерять доступ к премиум-функциям!`;
            
            const ids = adminIds.split(',').map(id => id.trim());
            for (const id of ids) {
                // Используем надежный POST-запрос
                await fetch('https://api.vk.com/method/messages.send', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: new URLSearchParams({
                        access_token: token,
                        user_id: id,
                        message: msg,
                        random_id: Math.floor(Math.random() * 1000000),
                        v: '5.131'
                    })
                });
            }
        }
    } catch (e) { console.error('Ошибка фонового уведомления:', e); }
}, 24 * 60 * 60 * 1000);

app.listen(port, '0.0.0.0', () => {
    console.log('==============================');
    console.log(`Сервер запущен на порту ${port}`);
    console.log('==============================');
});
