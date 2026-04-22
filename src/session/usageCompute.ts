"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.computeUsageFromLogs = computeUsageFromLogs;
const child_process_1 = require("child_process");
const fs = __importStar(require("fs"));
const os = __importStar(require("os"));
const path = __importStar(require("path"));
// Path to the credentials file Claude Code writes on Windows (and Linux)
const CREDENTIALS_FILE = path.join(os.homedir(), '.claude', '.credentials.json');
/**
 * Read OAuth credentials from ~/.claude/.credentials.json.
 * Claude Code writes this file on Windows and Linux instead of using a system keychain.
 */
function readCredentialsFromFile() {
    try {
        const raw = fs.readFileSync(CREDENTIALS_FILE, 'utf8').trim();
        if (!raw) {
            return null;
        }
        return JSON.parse(raw);
    }
    catch {
        return null;
    }
}
/**
 * Read OAuth credentials from the macOS Keychain.
 * Only called on darwin — will throw on other platforms.
 */
function readCredentialsFromKeychain() {
    const raw = (0, child_process_1.execFileSync)('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { encoding: 'utf8', timeout: 3000 }).trim();
    if (!raw) {
        return null;
    }
    return JSON.parse(raw);
}
/**
 * Resolve credentials regardless of platform.
 * Priority: macOS Keychain (darwin) → credentials file (all platforms).
 * The file fallback means Windows and Linux users get live usage data too.
 */
function resolveCredentials() {
    if (process.platform === 'darwin') {
        try {
            const creds = readCredentialsFromKeychain();
            if (creds) {
                return creds;
            }
        }
        catch {
            // Keychain unavailable — fall through to file
        }
    }
    return readCredentialsFromFile();
}
/**
 * Derive the plan tier label from OAuth credential fields.
 */
function derivePlanTier(oauth) {
    const tierRaw = oauth?.rateLimitTier ?? '';
    const sub = oauth?.subscriptionType ?? '';
    if (tierRaw.includes('max_20x')) {
        return 'Max 20x';
    }
    if (tierRaw.includes('max_5x')) {
        return 'Max 5x';
    }
    if (tierRaw.includes('max')) {
        return 'Max';
    }
    if (sub === 'pro') {
        return 'Pro';
    }
    return 'Free';
}
/**
 * Fetch live usage data by making a minimal API call to read rate-limit headers.
 * Works on macOS (Keychain), Windows, and Linux (.credentials.json file).
 */
function computeUsageFromLogs() {
    const EMPTY = {
        sessionPct: 0,
        weeklyPct: 0,
        sessionResetMs: 0,
        weeklyResetMs: 0,
        sessionWindowMs: 5 * 60 * 60 * 1000,
        weeklyWindowMs: 7 * 24 * 60 * 60 * 1000,
        live: false,
        planTier: '',
        overageInUse: false,
    };
    try {
        const creds = resolveCredentials();
        if (!creds) {
            return EMPTY;
        }
        const oauth = creds?.claudeAiOauth;
        if (!oauth) {
            return EMPTY;
        }
        const token = oauth.accessToken;
        if (!token) {
            return EMPTY;
        }
        // Check token expiry before making a network call
        const expiresAt = oauth.expiresAt;
        if (expiresAt && Date.now() > expiresAt) {
            return EMPTY;
        }
        const planTier = derivePlanTier(oauth);
        const result = (0, child_process_1.execFileSync)('node', ['-e', `
const https=require('https');
const body=JSON.stringify({model:'claude-haiku-4-5-20251001',max_tokens:1,messages:[{role:'user',content:'h'}]});
const req=https.request({hostname:'api.anthropic.com',path:'/v1/messages',method:'POST',headers:{'x-api-key':'${token}','anthropic-version':'2023-06-01','Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}},res=>{
  const h=res.headers;
  const out={sp:parseFloat(h['anthropic-ratelimit-unified-5h-utilization']||'0'),wp:parseFloat(h['anthropic-ratelimit-unified-7d-utilization']||'0'),sr:parseInt(h['anthropic-ratelimit-unified-5h-reset']||'0',10),wr:parseInt(h['anthropic-ratelimit-unified-7d-reset']||'0',10),ov:h['anthropic-ratelimit-unified-overage-in-use']==='true'};
  let d='';res.on('data',c=>d+=c);res.on('end',()=>console.log(JSON.stringify(out)));
});
req.on('error',()=>console.log('{}'));
req.write(body);req.end();
`], { encoding: 'utf8', timeout: 10000 }).trim();
        if (result) {
            const d = JSON.parse(result);
            const nowSec = Math.floor(Date.now() / 1000);
            return {
                sessionPct: Math.round(d.sp * 100),
                weeklyPct: Math.round(d.wp * 100),
                sessionResetMs: Math.max(0, (d.sr - nowSec) * 1000),
                weeklyResetMs: Math.max(0, (d.wr - nowSec) * 1000),
                sessionWindowMs: 5 * 60 * 60 * 1000,
                weeklyWindowMs: 7 * 24 * 60 * 60 * 1000,
                live: true,
                planTier,
                overageInUse: d.ov === true,
            };
        }
    }
    catch { /* credentials or API unavailable */ }
    return EMPTY;
}
//# sourceMappingURL=usageCompute.js.map
