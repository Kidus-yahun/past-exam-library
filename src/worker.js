import bcrypt from './bcryptjs.mjs';
import catalog from './catalog.mjs';

const SECURITY_HEADERS = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin'
};

const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization'
};

// Ephemeral in-memory topic notes fallback when no persistence table is attached
const inMemoryTopicNotes = [];

function jsonResponse(payload, status = 200, extraHeaders = {}) {
    return new Response(JSON.stringify(payload), {
        status,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            ...SECURITY_HEADERS,
            ...CORS_HEADERS,
            ...extraHeaders
        }
    });
}

function getJwtSecret(env) {
    return env.JWT_SECRET || 'past_exam_library_super_secret_jwt_key_2026';
}

function base64UrlEncodeBytes(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlEncodeString(str) {
    return base64UrlEncodeBytes(new TextEncoder().encode(str));
}

function base64UrlDecodeBytes(b64url) {
    const pad = b64url.length % 4 === 0 ? '' : '='.repeat(4 - (b64url.length % 4));
    const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/') + pad;
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

async function importHmacKey(secret, usage) {
    return crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        [usage]
    );
}

async function signJwt(user, env, expiresInSec = 7 * 24 * 60 * 60) {
    const header = base64UrlEncodeString(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const now = Math.floor(Date.now() / 1000);
    const payload = base64UrlEncodeString(JSON.stringify({
        id: user.id,
        username: user.username,
        role: user.role,
        fullName: user.fullName || user.username,
        iat: now,
        exp: now + expiresInSec
    }));
    const signingInput = `${header}.${payload}`;
    const key = await importHmacKey(getJwtSecret(env), 'sign');
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signingInput));
    return `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(sig))}`;
}

async function verifyJwt(token, env) {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    try {
        const key = await importHmacKey(getJwtSecret(env), 'verify');
        const sigBytes = base64UrlDecodeBytes(parts[2]);
        const valid = await crypto.subtle.verify(
            'HMAC',
            key,
            sigBytes,
            new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
        );
        if (!valid) return null;
        const payload = JSON.parse(new TextDecoder().decode(base64UrlDecodeBytes(parts[1])));
        if (payload.exp && Math.floor(Date.now() / 1000) > payload.exp) return null;
        return payload;
    } catch {
        return null;
    }
}

function timingSafeEqualString(a, b) {
    const enc = new TextEncoder();
    const ba = enc.encode(String(a || ''));
    const bb = enc.encode(String(b || ''));
    if (ba.length !== bb.length) return false;
    let diff = 0;
    for (let i = 0; i < ba.length; i++) {
        diff |= ba[i] ^ bb[i];
    }
    return diff === 0;
}

function normalizeResetCode(raw) {
    return String(raw || '').replace(/\D/g, '');
}

async function generatePasswordResetCode(user, env, dayOffset = 0) {
    const dayBucket = Math.floor(Date.now() / (24 * 60 * 60 * 1000)) + dayOffset;
    const hashFingerprint = String(user.passwordHash || '').slice(0, 14);
    const key = await importHmacKey(getJwtSecret(env), 'sign');
    const payload = `pel-reset:${user.id}:${hashFingerprint}:${dayBucket}`;
    const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload)));
    const num = (((sig[0] << 24) | (sig[1] << 16) | (sig[2] << 8) | sig[3]) >>> 0) % 900000 + 100000;
    return String(num);
}

async function verifyPasswordResetCode(user, providedCode, env) {
    const normalized = normalizeResetCode(providedCode);
    if (normalized.length !== 6) return false;
    for (const offset of [0, -1]) {
        const expected = normalizeResetCode(await generatePasswordResetCode(user, env, offset));
        if (timingSafeEqualString(normalized, expected)) {
            return true;
        }
    }
    return false;
}

function escapeEmailHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

async function sendResetCodeEmail(user, resetCode, env) {
    const recipientEmail = String(user?.email || '').trim();
    if (!recipientEmail || !recipientEmail.includes('@') || recipientEmail.endsWith('@student.library')) {
        return { sent: false, reason: 'no_real_email' };
    }

    const displayName = user.fullName || user.username || 'Student';
    const safeName = escapeEmailHtml(displayName);
    const subject = 'Your Past Exam Library Password Reset Code';
    const textBody = `Hello ${displayName},\n\nYour 1-time Past Exam Library password reset code is:\n\n${resetCode}\n\nEnter this code on the reset screen to set a new password. It expires in 24–48 hours and can be used once.\n\nIf you did not request this, you can safely ignore this email.`;
    const htmlBody = `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:480px;margin:0 auto;padding:24px;background:#0f172a;color:#f8fafc;border-radius:14px;"><h2 style="margin:0 0 12px;font-size:20px;color:#ffffff;">Past Exam Library</h2><p style="margin:0 0 16px;color:#cbd5e1;font-size:14px;">Hello ${safeName}, here is your 1-time password reset code:</p><div style="background:#1e293b;border:1px solid #4f46e5;border-radius:10px;padding:16px;text-align:center;font-family:monospace;font-size:22px;font-weight:700;letter-spacing:2px;color:#a5b4fc;margin-bottom:16px;">${resetCode}</div><p style="margin:0;color:#94a3b8;font-size:12.5px;">This code is valid for 24–48 hours and automatically expires once used. If you did not request this, you can ignore this email.</p></div>`;

    const brevoKey = String(env.BREVO_API_KEY || '').trim();
    const senderEmail = String(env.EMAIL_FROM || '').trim();
    if (brevoKey && senderEmail) {
        const res = await fetch('https://api.brevo.com/v3/smtp/email', {
            method: 'POST',
            headers: { 'api-key': brevoKey, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                sender: { name: 'Past Exam Library', email: senderEmail },
                to: [{ email: recipientEmail, name: displayName }],
                subject,
                textContent: textBody,
                htmlContent: htmlBody
            })
        });
        if (res.ok) return { sent: true, provider: 'brevo' };
        console.error(JSON.stringify({ message: 'brevo email error', status: res.status }));
    }

    const resendKey = String(env.RESEND_API_KEY || '').trim();
    if (resendKey) {
        const res = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                from: senderEmail ? `Past Exam Library <${senderEmail}>` : 'Past Exam Library <onboarding@resend.dev>',
                to: [recipientEmail],
                subject,
                text: textBody,
                html: htmlBody
            })
        });
        if (res.ok) return { sent: true, provider: 'resend' };
        console.error(JSON.stringify({ message: 'resend email error', status: res.status }));
    }

    return { sent: false, reason: 'provider_not_configured' };
}

function getSupabaseConfig(env) {
    const url = env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL || '';
    const key = env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_KEY || env.SUPABASE_ANON_KEY || env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '';
    return { url: url.replace(/\/+$/, ''), key, enabled: Boolean(url && key) };
}

async function supabaseFetch(env, restPath, options = {}) {
    const sb = getSupabaseConfig(env);
    if (!sb.enabled) return null;
    const res = await fetch(`${sb.url}/rest/v1/${restPath}`, {
        method: options.method || 'GET',
        headers: {
            apikey: sb.key,
            Authorization: `Bearer ${sb.key}`,
            'Content-Type': 'application/json',
            ...(options.headers || {})
        },
        body: options.body ? JSON.stringify(options.body) : undefined
    });
    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        console.error(JSON.stringify({ message: 'supabase request failed', path: restPath, status: res.status, error: errText.slice(0, 200) }));
        return null;
    }
    const text = await res.text();
    if (!text) return [];
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

function mapSupabaseUser(row) {
    if (!row) return null;
    return {
        id: row.id,
        username: row.username,
        email: row.email,
        passwordHash: row.password_hash,
        role: row.role,
        fullName: row.full_name,
        createdAt: row.created_at,
        lastLoginAt: row.last_login_at
    };
}

async function findUserByIdentifier(env, identifier) {
    const clean = encodeURIComponent(identifier.trim());
    const byUser = await supabaseFetch(env, `users?username=ilike.${clean}&limit=1`);
    if (Array.isArray(byUser) && byUser[0]) return mapSupabaseUser(byUser[0]);
    const byEmail = await supabaseFetch(env, `users?email=ilike.${clean}&limit=1`);
    if (Array.isArray(byEmail) && byEmail[0]) return mapSupabaseUser(byEmail[0]);
    return null;
}

async function authenticateRequest(request, env) {
    const authHeader = request.headers.get('Authorization') || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) return null;
    return verifyJwt(token, env);
}

function filterExams(url) {
    const grade = url.searchParams.get('grade');
    const semester = url.searchParams.get('semester');
    const examType = url.searchParams.get('examType');
    const subject = url.searchParams.get('subject');
    const search = url.searchParams.get('search');

    let results = catalog.exams || [];
    if (grade) {
        const g = grade.toLowerCase();
        results = results.filter(e => e.grade && e.grade.toLowerCase() === g);
    }
    if (semester) {
        const sem = semester.toLowerCase();
        results = results.filter(e => e.semester && e.semester.toLowerCase() === sem);
    }
    if (examType) {
        const et = examType.toLowerCase();
        results = results.filter(e => e.examType && e.examType.toLowerCase() === et);
    }
    if (subject) {
        const normSub = subject.toLowerCase().replace(/\s+/g, '');
        results = results.filter(e => e.subject && e.subject.toLowerCase().replace(/\s+/g, '') === normSub);
    }
    if (search) {
        const q = search.toLowerCase().trim();
        results = results.filter(e =>
            (e.title && e.title.toLowerCase().includes(q)) ||
            (e.subject && e.subject.toLowerCase().includes(q)) ||
            (e.grade && e.grade.toLowerCase().includes(q)) ||
            (e.examType && e.examType.toLowerCase().includes(q)) ||
            (e.semester && e.semester.toLowerCase().includes(q))
        );
    }
    return results;
}

function filterQuestions(url) {
    const grade = url.searchParams.get('grade');
    const subject = url.searchParams.get('subject');
    const semester = url.searchParams.get('semester');
    const examType = url.searchParams.get('examType');
    const search = url.searchParams.get('search');
    const examId = url.searchParams.get('examId');
    const exactOnly = url.searchParams.get('exactOnly') === 'true' || url.searchParams.get('exactOnly') === '1';

    let results = catalog.questions || [];
    const clean = str => (str || '').toLowerCase().replace(/[\s_-]+/g, '');
    const cleanType = str => clean(str).replace(/exam$/i, '');

    if (examId) {
        results = results.filter(q => q.examId && q.examId.toLowerCase() === examId.toLowerCase());
    }
    if (grade) {
        const normGrade = clean(grade);
        results = results.filter(q => q.grade && clean(q.grade) === normGrade);
    }
    if (subject) {
        const normSub = clean(subject);
        results = results.filter(q => q.subject && clean(q.subject) === normSub);
    }

    let narrowed = [...results];
    if (semester && semester !== 'All' && semester !== 'Practice Bank') {
        const semClean = clean(semester);
        const semFiltered = narrowed.filter(q => q.semester && (clean(q.semester) === semClean || clean(q.semester).includes(semClean) || semClean.includes(clean(q.semester))));
        if (semFiltered.length > 0) narrowed = semFiltered;
    }
    if (examType && examType !== 'All') {
        const typeClean = cleanType(examType);
        const typeFiltered = narrowed.filter(q => q.examType && (cleanType(q.examType) === typeClean || cleanType(q.examType).includes(typeClean) || typeClean.includes(cleanType(q.examType))));
        if (exactOnly || typeFiltered.length > 0) narrowed = typeFiltered;
    }

    if (narrowed.length > 0 || exactOnly) {
        results = narrowed;
    }

    if (search) {
        const s = search.toLowerCase().trim();
        results = results.filter(q =>
            (q.question && q.question.toLowerCase().includes(s)) ||
            (q.subject && q.subject.toLowerCase().includes(s)) ||
            (q.grade && q.grade.toLowerCase().includes(s))
        );
    }
    return results;
}

async function readJsonBody(request) {
    try {
        return await request.json();
    } catch {
        return {};
    }
}

async function logActivityToSupabase(env, logData) {
    const id = logData.id || `act_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`;
    await supabaseFetch(env, 'activity_logs', {
        method: 'POST',
        headers: { Prefer: 'return=minimal' },
        body: {
            id,
            type: logData.type,
            user_id: logData.userId || null,
            username: logData.username || 'student',
            full_name: logData.fullName || null,
            target_id: logData.targetId || null,
            target_name: logData.targetName || logData.examTitle || null,
            grade: logData.grade || null,
            subject: logData.subject || null,
            details: logData.details || null,
            timestamp: logData.timestamp || new Date().toISOString()
        }
    });

    if (logData.type === 'practice') {
        await supabaseFetch(env, 'quiz_attempts', {
            method: 'POST',
            headers: { Prefer: 'return=minimal' },
            body: {
                id: `quiz_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`,
                user_id: logData.userId || null,
                username: logData.username || 'student',
                grade: logData.grade || null,
                subject: logData.subject || null,
                score: logData.score || 0,
                total: logData.totalQuestions || 0,
                percentage: logData.percentage || 0,
                timestamp: new Date().toISOString()
            }
        });
    }
}

async function handleApi(request, env, ctx, url) {
    if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: { ...CORS_HEADERS, ...SECURITY_HEADERS } });
    }

    const path = url.pathname;
    const method = request.method.toUpperCase();

    if (path === '/api/health' && method === 'GET') {
        return jsonResponse({ ok: true, status: 'healthy', runtime: 'cloudflare-workers' });
    }

    if (path === '/api/categories' && method === 'GET') {
        return jsonResponse(
            { success: true, categories: catalog.categories },
            200,
            { 'Cache-Control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=600' }
        );
    }

    if (path === '/api/exams' && method === 'GET') {
        const exams = filterExams(url);
        return jsonResponse(
            { success: true, count: exams.length, exams },
            200,
            { 'Cache-Control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=600' }
        );
    }

    if (path === '/api/practice' && method === 'GET') {
        const questions = filterQuestions(url);
        return jsonResponse(
            { success: true, count: questions.length, questions },
            200,
            { 'Cache-Control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=600' }
        );
    }

    if (path === '/api/auth/login' && method === 'POST') {
        const body = await readJsonBody(request);
        const loginIdentifier = String(body.username || body.email || '').trim();
        const password = String(body.password || '');
        if (!loginIdentifier || !password) {
            return jsonResponse({ success: false, message: 'Email/username and password are required' }, 400);
        }
        if (password === 'admin123') {
            return jsonResponse({
                success: false,
                message: 'The default demo admin password has been retired for security. Set ADMIN_PASSWORD in Worker secrets.'
            }, 401);
        }

        let user = await findUserByIdentifier(env, loginIdentifier);
        const envAdminPass = String(env.ADMIN_PASSWORD || '').trim();

        // Allow ADMIN_PASSWORD bootstrap sign-in for 'admin' even if Supabase users table is not seeded with admin
        if (!user && loginIdentifier.toLowerCase() === 'admin' && envAdminPass && timingSafeEqualString(password, envAdminPass)) {
            user = {
                id: 'u_admin',
                username: 'admin',
                email: 'admin@library.local',
                role: 'admin',
                fullName: 'Library Administrator'
            };
        }

        if (!user) {
            return jsonResponse({ success: false, message: 'Invalid username or password' }, 401);
        }

        let isMatch = false;
        if (user.role === 'admin') {
            if (envAdminPass && timingSafeEqualString(password, envAdminPass)) {
                isMatch = true;
            } else if (user.passwordHash && !user.passwordHash.startsWith('REVOKED')) {
                isMatch = bcrypt.compareSync(password, user.passwordHash);
            } else {
                return jsonResponse({
                    success: false,
                    message: 'Admin access is locked. Set ADMIN_PASSWORD as a Worker secret.'
                }, 401);
            }
        } else {
            isMatch = Boolean(user.passwordHash && !user.passwordHash.startsWith('REVOKED') && bcrypt.compareSync(password, user.passwordHash));
        }

        if (!isMatch) {
            return jsonResponse({ success: false, message: 'Invalid username or password' }, 401);
        }

        const token = await signJwt(user, env);
        ctx.waitUntil(logActivityToSupabase(env, {
            type: 'login',
            userId: user.id,
            username: user.username,
            fullName: user.fullName || user.username,
            role: user.role,
            details: 'Signed in to account'
        }));

        return jsonResponse({
            success: true,
            message: 'Login successful',
            token,
            user: {
                id: user.id,
                username: user.username,
                email: user.email,
                role: user.role,
                fullName: user.fullName || user.username
            }
        });
    }

    if (path === '/api/auth/register' && method === 'POST') {
        const body = await readJsonBody(request);
        const password = String(body.password || '');
        if (password.trim().length < 4) {
            return jsonResponse({ success: false, message: 'Password must be at least 4 characters long' }, 400);
        }
        const identifier = String(body.email || body.username || '').trim();
        if (!identifier) {
            return jsonResponse({ success: false, message: 'Email or username is required' }, 400);
        }

        let email = body.email ? String(body.email).trim() : '';
        let username = body.username ? String(body.username).trim() : '';
        if (identifier.includes('@')) {
            email = identifier;
            if (!username) username = identifier.split('@')[0].replace(/[^a-zA-Z0-9_.]/g, '') || 'student';
        } else {
            if (!username) username = identifier;
            if (!email) email = `${username.toLowerCase()}@student.library`;
        }

        const sb = getSupabaseConfig(env);
        if (!sb.enabled) {
            return jsonResponse({ success: false, message: 'Cloud account service is not configured yet' }, 503);
        }

        const existingByEmail = await supabaseFetch(env, `users?email=ilike.${encodeURIComponent(email)}&limit=1`);
        if (Array.isArray(existingByEmail) && existingByEmail[0]) {
            return jsonResponse({
                success: false,
                code: 'ALREADY_EXISTS',
                message: 'This email is already registered. Tap "I already have an account" to log in.'
            }, 400);
        }

        const existingByUser = await supabaseFetch(env, `users?username=ilike.${encodeURIComponent(username)}&limit=1`);
        if (Array.isArray(existingByUser) && existingByUser[0]) {
            if (!identifier.includes('@')) {
                return jsonResponse({
                    success: false,
                    code: 'ALREADY_EXISTS',
                    message: 'This username is already registered. Tap "I already have an account" to log in, or pick a different username.'
                }, 400);
            }
            username = `${username}_${Math.floor(100 + Math.random() * 900)}`;
        }

        const passwordHash = bcrypt.hashSync(password, bcrypt.genSaltSync(10));
        const newId = `u_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`;
        const fullName = body.fullName ? String(body.fullName).trim() : username;

        const inserted = await supabaseFetch(env, 'users', {
            method: 'POST',
            headers: { Prefer: 'return=representation' },
            body: {
                id: newId,
                username,
                email,
                password_hash: passwordHash,
                role: 'student',
                full_name: fullName,
                created_at: new Date().toISOString(),
                last_login_at: new Date().toISOString()
            }
        });

        if (!Array.isArray(inserted) || !inserted[0]) {
            return jsonResponse({
                success: false,
                message: 'Could not save your account right now. Please try again.'
            }, 500);
        }

        const newUser = mapSupabaseUser(inserted[0]);

        const token = await signJwt(newUser, env);
        ctx.waitUntil(logActivityToSupabase(env, {
            type: 'register',
            userId: newUser.id,
            username: newUser.username,
            fullName: newUser.fullName,
            role: 'student',
            details: 'New student registered and signed in'
        }));

        return jsonResponse({
            success: true,
            message: 'Registration successful',
            token,
            user: {
                id: newUser.id,
                username: newUser.username,
                email: newUser.email,
                role: newUser.role,
                fullName: newUser.fullName
            }
        }, 201);
    }

    if (path === '/api/auth/forgot-password' && method === 'POST') {
        const body = await readJsonBody(request);
        const identifier = String(body.identifier || body.email || body.username || '').trim();
        if (!identifier) {
            return jsonResponse({ success: false, message: 'Please enter your email address or username' }, 400);
        }

        const user = await findUserByIdentifier(env, identifier);
        let emailResult = { sent: false };
        if (user && user.role !== 'admin') {
            const resetCode = await generatePasswordResetCode(user, env, 0);
            emailResult = await sendResetCodeEmail(user, resetCode, env);
            ctx.waitUntil(logActivityToSupabase(env, {
                type: 'password_reset',
                userId: user.id,
                username: user.username,
                fullName: user.fullName || user.username,
                details: emailResult.sent
                    ? `Sent 1-time reset code email via ${emailResult.provider}`
                    : 'Student requested password reset'
            }));
        }

        const hasProvider = Boolean(
            (String(env.BREVO_API_KEY || '').trim() && String(env.EMAIL_FROM || '').trim()) ||
            String(env.RESEND_API_KEY || '').trim()
        );

        return jsonResponse({
            success: true,
            emailed: Boolean(emailResult.sent),
            emailConfigured: hasProvider,
            message: emailResult.sent
                ? 'If that email is registered, a 6-digit verification code has been sent.'
                : 'Reset request recorded. Enter your 6-digit verification code to continue.'
        });
    }

    if (path === '/api/auth/verify-reset-code' && method === 'POST') {
        const body = await readJsonBody(request);
        const identifier = String(body.identifier || body.email || body.username || '').trim();
        const resetCode = String(body.resetCode || body.code || '').trim();
        if (!identifier || !resetCode) {
            return jsonResponse({ success: false, message: 'Account and 6-digit code are required' }, 400);
        }
        const user = await findUserByIdentifier(env, identifier);
        if (!user || user.role === 'admin') {
            return jsonResponse({ success: false, message: 'Invalid verification code' }, 401);
        }
        const valid = await verifyPasswordResetCode(user, resetCode, env);
        if (!valid) {
            return jsonResponse({ success: false, message: 'Invalid or expired verification code' }, 401);
        }
        return jsonResponse({ success: true });
    }

    if (path === '/api/auth/reset-password' && method === 'POST') {
        const body = await readJsonBody(request);
        const identifier = String(body.identifier || body.email || body.username || '').trim();
        const resetCode = String(body.resetCode || body.code || '').trim();
        const newPassword = String(body.newPassword || body.password || '');

        if (!identifier || !resetCode) {
            return jsonResponse({ success: false, message: 'Account identifier and reset code are required' }, 400);
        }
        if (newPassword.trim().length < 4) {
            return jsonResponse({ success: false, message: 'New password must be at least 4 characters long' }, 400);
        }

        const sb = getSupabaseConfig(env);
        if (!sb.enabled) {
            return jsonResponse({ success: false, message: 'Cloud account service is not configured yet' }, 503);
        }

        const user = await findUserByIdentifier(env, identifier);
        if (!user || user.role === 'admin') {
            return jsonResponse({ success: false, message: 'Invalid account or reset code' }, 401);
        }

        const validCode = await verifyPasswordResetCode(user, resetCode, env);
        if (!validCode) {
            return jsonResponse({ success: false, message: 'Invalid or expired reset code. Request a new code from an admin.' }, 401);
        }

        const newHash = bcrypt.hashSync(newPassword, bcrypt.genSaltSync(10));
        const nowIso = new Date().toISOString();
        const updatedRows = await supabaseFetch(env, `users?id=eq.${encodeURIComponent(user.id)}`, {
            method: 'PATCH',
            headers: { Prefer: 'return=representation' },
            body: { password_hash: newHash, last_login_at: nowIso }
        });
        if (!Array.isArray(updatedRows) || !updatedRows[0]) {
            return jsonResponse({ success: false, message: 'Could not update password. Please try again.' }, 500);
        }

        const refreshedUser = mapSupabaseUser(updatedRows[0]);
        const token = await signJwt(refreshedUser, env);
        ctx.waitUntil(logActivityToSupabase(env, {
            type: 'password_reset_complete',
            userId: refreshedUser.id,
            username: refreshedUser.username,
            fullName: refreshedUser.fullName || refreshedUser.username,
            details: 'Student password reset via one-time recovery code'
        }));

        return jsonResponse({
            success: true,
            message: 'Password updated! You are now signed in.',
            token,
            user: {
                id: refreshedUser.id,
                username: refreshedUser.username,
                email: refreshedUser.email,
                role: refreshedUser.role,
                fullName: refreshedUser.fullName || refreshedUser.username
            }
        });
    }

    if (path === '/api/auth/me' && method === 'GET') {
        const decoded = await authenticateRequest(request, env);
        if (!decoded) return jsonResponse({ success: false, message: 'Access token required' }, 401);
        const rows = await supabaseFetch(env, `users?id=eq.${encodeURIComponent(decoded.id)}&limit=1`);
        const user = (Array.isArray(rows) && rows[0]) ? mapSupabaseUser(rows[0]) : decoded;
        return jsonResponse({
            success: true,
            user: {
                id: user.id,
                username: user.username,
                email: user.email,
                role: user.role,
                fullName: user.fullName || user.username
            }
        });
    }

    if (path === '/api/auth/profile' && method === 'PUT') {
        const decoded = await authenticateRequest(request, env);
        if (!decoded) return jsonResponse({ success: false, message: 'Access token required' }, 401);
        const body = await readJsonBody(request);
        if (body.fullName !== undefined && !String(body.fullName).trim()) {
            return jsonResponse({ success: false, message: 'Full name cannot be empty' }, 400);
        }
        const updates = {};
        if (body.fullName) updates.full_name = String(body.fullName).trim();
        if (Object.keys(updates).length > 0) {
            await supabaseFetch(env, `users?id=eq.${encodeURIComponent(decoded.id)}`, {
                method: 'PATCH',
                headers: { Prefer: 'return=representation' },
                body: updates
            });
        }
        return jsonResponse({
            success: true,
            message: 'Profile updated successfully',
            user: {
                id: decoded.id,
                username: decoded.username,
                email: body.email || decoded.email,
                role: decoded.role,
                fullName: body.fullName ? String(body.fullName).trim() : decoded.fullName,
                avatarId: body.avatarId,
                bannerTheme: body.bannerTheme
            }
        });
    }

    if (path === '/api/activity/log' && method === 'POST') {
        const decoded = await authenticateRequest(request, env);
        const body = await readJsonBody(request);
        if (!body.type) {
            return jsonResponse({ success: false, message: 'Activity type is required' }, 400);
        }
        const entry = {
            id: `act_${Date.now()}_${crypto.randomUUID().slice(0, 5)}`,
            type: body.type,
            userId: decoded ? decoded.id : null,
            username: decoded ? decoded.username : (body.username ? String(body.username).slice(0, 30) : 'student'),
            fullName: decoded ? (decoded.fullName || decoded.username) : (body.fullName ? String(body.fullName).slice(0, 50) : 'Student'),
            role: decoded ? decoded.role : 'student',
            grade: body.grade,
            subject: body.subject,
            examTitle: body.examTitle,
            score: body.score,
            totalQuestions: body.totalQuestions,
            percentage: body.percentage,
            details: body.details,
            timestamp: new Date().toISOString()
        };
        ctx.waitUntil(logActivityToSupabase(env, entry));
        return jsonResponse({ success: true, log: entry });
    }

    if (path === '/api/activity/logs' && method === 'GET') {
        const decoded = await authenticateRequest(request, env);
        if (!decoded) return jsonResponse({ success: false, message: 'Access token required' }, 401);
        if (decoded.role !== 'admin') return jsonResponse({ success: false, message: 'Administrator privileges required' }, 403);
        const limit = parseInt(url.searchParams.get('limit') || '200', 10);
        const rows = (await supabaseFetch(env, `activity_logs?order=timestamp.desc&limit=${limit}`)) || [];
        const logs = rows.map(d => ({
            id: d.id,
            type: d.type,
            userId: d.user_id,
            username: d.username,
            fullName: d.full_name,
            grade: d.grade,
            subject: d.subject,
            details: d.details,
            targetId: d.target_id,
            targetName: d.target_name,
            timestamp: d.timestamp,
            isCloud: true
        }));
        return jsonResponse({ success: true, count: logs.length, logs, isCloud: getSupabaseConfig(env).enabled });
    }

    if (path === '/api/activity/stats' && method === 'GET') {
        const decoded = await authenticateRequest(request, env);
        if (!decoded) return jsonResponse({ success: false, message: 'Access token required' }, 401);
        if (decoded.role !== 'admin') return jsonResponse({ success: false, message: 'Administrator privileges required' }, 403);
        const rows = (await supabaseFetch(env, 'activity_logs?order=timestamp.desc&limit=1000')) || [];
        const totalLogins = rows.filter(l => l.type === 'login' || l.type === 'register').length;
        const totalDownloads = rows.filter(l => l.type === 'download' || l.type === 'preview').length;
        const totalPractices = rows.filter(l => l.type === 'practice').length;
        return jsonResponse({
            success: true,
            stats: { totalLogins, totalDownloads, totalPractices, avgScore: 0 },
            isCloud: getSupabaseConfig(env).enabled
        });
    }

    if (path === '/api/stats' && method === 'GET') {
        const decoded = await authenticateRequest(request, env);
        if (!decoded) return jsonResponse({ success: false, message: 'Access token required' }, 401);
        if (decoded.role !== 'admin') return jsonResponse({ success: false, message: 'Administrator privileges required' }, 403);
        const totalSubjects = Object.values((catalog.categories && catalog.categories.subjects) || {})
            .reduce((acc, arr) => acc + (Array.isArray(arr) ? arr.length : 0), 0);
        return jsonResponse({
            success: true,
            stats: {
                totalExams: (catalog.exams || []).length,
                totalGrades: ((catalog.categories && catalog.categories.grades) || []).length,
                totalUsers: 0,
                totalSubjects,
                totalQuestions: (catalog.questions || []).length,
                totalLogins: 0,
                totalDownloads: 0,
                totalPractices: 0
            }
        });
    }

    if (path === '/api/admin/students' && method === 'GET') {
        const decoded = await authenticateRequest(request, env);
        if (!decoded) return jsonResponse({ success: false, message: 'Access token required' }, 401);
        if (decoded.role !== 'admin') return jsonResponse({ success: false, message: 'Administrator privileges required' }, 403);
        const search = (url.searchParams.get('search') || '').trim().toLowerCase();
        const rows = (await supabaseFetch(env, 'users?select=id,username,email,full_name,role,created_at,last_login_at&order=created_at.desc')) || [];
        let students = rows.map(d => ({
            id: d.id,
            username: d.username,
            email: d.email,
            fullName: d.full_name,
            role: d.role,
            createdAt: d.created_at,
            lastLoginAt: d.last_login_at,
            downloadsCount: 0,
            quizzesCount: 0
        }));
        if (search) {
            students = students.filter(s =>
                (s.username && s.username.toLowerCase().includes(search)) ||
                (s.email && s.email.toLowerCase().includes(search)) ||
                (s.fullName && s.fullName.toLowerCase().includes(search))
            );
        }
        return jsonResponse({
            success: true,
            total: students.length,
            isCloudConnected: getSupabaseConfig(env).enabled,
            students
        });
    }

    if (path.startsWith('/api/admin/students/') && path.endsWith('/reset-code') && method === 'POST') {
        const decoded = await authenticateRequest(request, env);
        if (!decoded) return jsonResponse({ success: false, message: 'Access token required' }, 401);
        if (decoded.role !== 'admin') return jsonResponse({ success: false, message: 'Administrator privileges required' }, 403);

        const targetId = decodeURIComponent(path.slice('/api/admin/students/'.length, -'/reset-code'.length));
        if (!targetId) {
            return jsonResponse({ success: false, message: 'Student ID is required' }, 400);
        }

        const rows = await supabaseFetch(env, `users?id=eq.${encodeURIComponent(targetId)}&limit=1`);
        const user = (Array.isArray(rows) && rows[0]) ? mapSupabaseUser(rows[0]) : null;
        if (!user) {
            return jsonResponse({ success: false, message: 'Student account not found' }, 404);
        }
        if (user.role === 'admin') {
            return jsonResponse({ success: false, message: 'Admin passwords are managed via Worker secrets' }, 400);
        }

        const resetCode = await generatePasswordResetCode(user, env, 0);
        return jsonResponse({
            success: true,
            resetCode,
            expiresIn: '24–48 hours (single use)',
            student: {
                id: user.id,
                username: user.username,
                email: user.email,
                fullName: user.fullName || user.username
            }
        });
    }

    if (path === '/api/topic-notes' && method === 'GET') {
        const grade = url.searchParams.get('grade');
        const subject = url.searchParams.get('subject');
        const unitIndex = url.searchParams.get('unitIndex');
        let notes = inMemoryTopicNotes;
        if (grade) notes = notes.filter(n => n.grade === grade);
        if (subject) notes = notes.filter(n => n.subject === subject);
        if (unitIndex !== null && unitIndex !== '') {
            notes = notes.filter(n => String(n.unitIndex) === String(unitIndex));
        }
        return jsonResponse({ success: true, count: notes.length, notes });
    }

    if (path === '/api/topic-notes' && method === 'POST') {
        const body = await readJsonBody(request);
        const content = String(body.content || '').trim();
        if (!content) return jsonResponse({ success: false, message: 'Note content cannot be empty' }, 400);
        const newNote = {
            id: `note_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`,
            grade: body.grade || 'Grade 12',
            subject: body.subject || 'Mathematics',
            unitIndex: parseInt(body.unitIndex, 10) || 0,
            author: (body.author && String(body.author).trim()) || 'Student Contributor',
            tag: body.tag || 'Exam Shortcut',
            content,
            likes: 0,
            timestamp: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
            createdAt: new Date().toISOString()
        };
        inMemoryTopicNotes.unshift(newNote);
        return jsonResponse({ success: true, message: 'Note added successfully', note: newNote }, 201);
    }

    if (path.startsWith('/api/topic-notes/') && path.endsWith('/like') && method === 'POST') {
        const noteId = path.slice('/api/topic-notes/'.length, -'/like'.length);
        const note = inMemoryTopicNotes.find(n => n.id === noteId);
        if (!note) return jsonResponse({ success: false, message: 'Note not found' }, 404);
        note.likes = (note.likes || 0) + 1;
        return jsonResponse({ success: true, likes: note.likes });
    }

    if (path.startsWith('/api/topic-notes/') && method === 'DELETE') {
        const noteId = path.slice('/api/topic-notes/'.length);
        const idx = inMemoryTopicNotes.findIndex(n => n.id === noteId);
        if (idx === -1) return jsonResponse({ success: false, message: 'Note not found' }, 404);
        inMemoryTopicNotes.splice(idx, 1);
        return jsonResponse({ success: true, message: 'Note deleted successfully' });
    }

    if (path === '/api/ai-tutor' && method === 'POST') {
        const body = await readJsonBody(request);
        if (!body.message) {
            return jsonResponse({ success: false, message: 'Message is required' }, 400);
        }
        const apiKey = env.GEMINI_API_KEY;
        if (apiKey) {
            const systemInstruction = `You are Archie, an inspiring, energetic, and highly effective AI Study Coach for Ethiopian secondary school students (Grades 9-12, Ethiopian Curriculum).\nYour mission is to make students study, keep them focused, and master their subjects.\nCurrent student context:\n- Grade: ${body.grade || 'Grade 12'}\n- Subject: ${body.subject || 'General'}\n${body.currentQuestion ? `- Currently practicing question: "${body.currentQuestion.questionText}". Options: ${(body.currentQuestion.options || []).join(', ')}` : ''}\nKey rules:\n1. Be concise, direct, and encouraging.\n2. Socratic teaching: guide with a hint or formula first.\n3. Keep them motivated during their study sprint.`;
            const promptText = `${systemInstruction}\n\nStudent asks: "${body.message}"`;
            try {
                const geminiRes = await fetch(
                    `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
                    {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ contents: [{ parts: [{ text: promptText }] }] })
                    }
                );
                if (geminiRes.ok) {
                    const geminiData = await geminiRes.json();
                    const reply = geminiData.candidates?.[0]?.content?.parts?.[0]?.text;
                    if (reply) return jsonResponse({ success: true, reply, source: 'gemini' });
                }
            } catch (err) {
                console.error(JSON.stringify({ message: 'ai tutor upstream error', error: err instanceof Error ? err.message : String(err) }));
            }
        }
        return jsonResponse({ success: true, reply: null, source: 'fallback' });
    }

    return jsonResponse({ success: false, message: 'API route not found' }, 404);
}

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        const lowerPath = url.pathname.toLowerCase();

        // Defense-in-depth: never expose internal config/source paths
        const blockedPrefixes = ['/data', '/server', '/scripts', '/.git', '/.env', '/node_modules'];
        const blockedFiles = ['/package.json', '/package-lock.json', '/vercel.json', '/render.yaml', '/cloudflare.config.ts', '/wrangler.jsonc'];
        if (blockedPrefixes.some(p => lowerPath === p || lowerPath.startsWith(`${p}/`)) || blockedFiles.includes(lowerPath)) {
            return new Response('Not Found', { status: 404, headers: SECURITY_HEADERS });
        }

        if (url.pathname.startsWith('/api/')) {
            try {
                return await handleApi(request, env, ctx, url);
            } catch (err) {
                console.error(JSON.stringify({ message: 'unhandled api error', path: url.pathname, error: err instanceof Error ? err.message : String(err) }));
                return jsonResponse({ success: false, message: 'Internal server error' }, 500);
            }
        }

        // Serve static asset from Workers Static Assets binding first
        if (env.ASSETS) {
            const assetRes = await env.ASSETS.fetch(request);
            const contentType = (assetRes.headers.get('content-type') || '').toLowerCase();
            const isMissingExamHtml = url.pathname.startsWith('/exams/') && contentType.includes('text/html');
            if (assetRes.status !== 404 && !isMissingExamHtml) {
                return assetRes;
            }
            if (url.pathname.startsWith('/exams/')) {
                return new Response('Exam PDF not found', { status: 404, headers: SECURITY_HEADERS });
            }
        }

        return new Response('Not Found', { status: 404, headers: SECURITY_HEADERS });
    }
};
