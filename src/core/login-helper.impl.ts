"use strict";

import EventEmitter from "node:events";
import axios from "axios";
import { DataTypes } from "sequelize";

import { attachLegacyApiSurface } from "../app/attach-legacy-api";
import { attachClientFacade } from "../compat/api-registry";
import models from "../database/models";
import logger from "../func/logger";
import { createRemoteClient } from "../remote/remoteClient";
import { saveCookies, getAppState } from "../utils/client";
import { getFrom } from "../utils/constants";

import { createAuthCore } from "./auth-helpers";
import { loadConfig } from "./config";
import { attachMqttCompatibility } from "./mqtt";
import { setOptions } from "./options";
import { createRequestCore } from "./request";
import {
  attachThreadUpdater,
  createApiFacade,
  createFcaState
} from "./state";
import { attachThreadInfoRealtimeSync } from "./thread-info-realtime-sync";

const { config } = loadConfig();

const axiosBase = axios;
const requestCore = createRequestCore();

const {
  get,
  jar,
  makeDefaults
} = requestCore;

const authCore = createAuthCore({
  config,
  logger,
  axiosBase
});

const REGION_MAP = authCore.REGION_MAP;

// This module intentionally uses Loose for legacy FCA values that may be
// primitives, null, functions or plain objects across the compatibility API.
type Loose = any;

interface SessionState {
  html: string;
  cookies: Loose[];
  userID: string | null;
  responseUrl?: string;
}

interface FacebookPageAnalysis {
  userID: string | null;
  fb_dtsg: string | null;
  region: string | null;
  mqttEndpoint: string | null;
  irisSeqID: string | null;
  clientID: string | null;
  isLoginPage: boolean;
  isCheckpoint: boolean;
  isErrorPage: boolean;
}

const DEFAULT_REQUEST_TIMEOUT = 30000;
const DEFAULT_SESSION_ATTEMPTS = 3;
const FACEBOOK_COOKIE_DOMAIN = ".facebook.com";

const LOGIN_URL_PATTERNS = [
  /\/login(?:\.php)?(?:[/?#]|$)/i,
  /\/recover(?:\/|[/?#]|$)/i
];

const CHECKPOINT_URL_PATTERNS = [
  /\/checkpoint(?:\/|[/?#]|$)/i,
  /\/two_factor(?:\/|[/?#]|$)/i
];

const LOGIN_HTML_PATTERNS = [
  /name=["']email["']/i,
  /name=["']pass["']/i,
  /id=["']login_form["']/i,
  /login_form/i
];

const CHECKPOINT_HTML_PATTERNS = [
  /checkpoint\/block/i,
  /checkpoint\/\?/
];

/* -------------------------------------------------------------------------- */
/* General helpers                                                            */
/* -------------------------------------------------------------------------- */

function errMsg(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isValidUID(uid: unknown): uid is string {
  if (uid === undefined || uid === null) {
    return false;
  }

  const value = String(uid).trim();

  return /^\d+$/.test(value) &&
    /[1-9]/.test(value);
}

function normalizeUID(uid: unknown): string | null {
  if (!isValidUID(uid)) {
    return null;
  }

  return String(uid).trim();
}

function safeString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function getResponseUrl(response: Loose): string {
  const candidates = [
    response?.request?.res?.responseUrl,
    response?.request?.responseURL,
    response?.config?.url
  ];

  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate) {
      try {
        return new URL(
          candidate,
          "https://www.facebook.com"
        ).toString();
      } catch {
        // Try the next candidate.
      }
    }
  }

  return "";
}

function isFacebookDomain(domain: unknown): boolean {
  if (typeof domain !== "string") {
    return false;
  }

  const normalized = domain
    .trim()
    .toLowerCase()
    .replace(/^\./, "")
    .replace(/\.$/, "");

  return normalized === "facebook.com" ||
    normalized.endsWith(".facebook.com");
}

function isFacebookCookieDomain(domain: unknown): boolean {
  if (typeof domain !== "string") {
    return false;
  }

  const normalized = domain.trim().toLowerCase();

  return normalized === "facebook.com" ||
    normalized === ".facebook.com" ||
    isFacebookDomain(normalized);
}

/* -------------------------------------------------------------------------- */
/* Facebook response analysis                                                 */
/* -------------------------------------------------------------------------- */

function parseRegion(html: string): string {
  return authCore.parseRegion(html);
}

function extractUIDFromHTML(body: unknown): string | null {
  const html = safeString(body);

  if (!html) {
    return null;
  }

  const patterns = [
    /"USER_ID"\s*:\s*"(\d+)"/,
    /"USER_ID"\s*:\s*(\d+)/,
    /\["CurrentUserInitialData",\[\],\{[\s\S]*?"USER_ID"\s*:\s*"(\d+)"/
  ];

  for (const pattern of patterns) {
    const match = html.match(pattern);
    const uid = normalizeUID(match?.[1]);

    if (uid) {
      return uid;
    }
  }

  return null;
}

function extractDTSGFromHTML(html: string): string | null {
  if (!html) {
    return null;
  }

  const patterns = [
    /"DTSGInitialData"[\s\S]{0,500}?"token"\s*:\s*"([^"]+)"/,
    /"token"\s*:\s*"([^"]+)"[\s\S]{0,200}?"async_get_token"/,
    /name=["']fb_dtsg["'][^>]*value=["']([^"']+)["']/i
  ];

  for (const pattern of patterns) {
    const match = html.match(pattern);

    if (match?.[1]) {
      return match[1]
        .replace(/\\u0026/g, "&")
        .replace(/\\\//g, "/");
    }
  }

  return null;
}

function extractMqttEndpointFromHTML(
  html: string
): string | null {
  if (!html) {
    return null;
  }

  const patterns = [
    /"endpoint"\s*:\s*"((?:https?|wss?):\\?\/\\?\/[^"]+)"/i,
    /"endpoint"\s*:\s*"([^"]*mqtt[^"]*)"/i,
    /endpoint\\":\\"([^\\"]+)\\"/i
  ];

  for (const pattern of patterns) {
    const match = html.match(pattern);

    if (!match?.[1]) {
      continue;
    }

    const endpoint = match[1]
      .replace(/\\\//g, "/")
      .replace(/\\u0026/g, "&");

    try {
      const parsed = new URL(endpoint);

      if (
        parsed.protocol === "wss:" &&
        parsed.hostname === "edge-chat.facebook.com" &&
        parsed.pathname === "/chat" &&
        (parsed.port === "" || parsed.port === "443") &&
        !parsed.username &&
        !parsed.password &&
        !parsed.hash
      ) {
        return parsed.toString();
      }
    } catch {
      // Ignore malformed endpoint values.
    }
  }

  return null;
}

function extractIrisSeqIDFromHTML(
  html: string
): string | null {
  if (!html) {
    return null;
  }

  const patterns = [
    /"irisSeqID"\s*:\s*"?(\d+)"?/i,
    /"seqID"\s*:\s*"?(\d+)"?/i,
    /"last_seq_id"\s*:\s*"?(\d+)"?/i
  ];

  for (const pattern of patterns) {
    const match = html.match(pattern);

    if (match?.[1] && /^\d+$/.test(match[1])) {
      return match[1];
    }
  }

  return null;
}

function extractMqttClientIDFromHTML(
  html: string
): string | null {
  if (!html) {
    return null;
  }

  const value = getFrom(
    html,
    '["MqttWebDeviceID",[],{"clientID":"',
    '"'
  );

  return value ? String(value) : null;
}

function analyzeFacebookPage(
  html: string,
  responseUrl = ""
): FacebookPageAnalysis {
  const page = safeString(html);
  const url = safeString(responseUrl);

  const isCheckpoint =
    CHECKPOINT_URL_PATTERNS.some(pattern => pattern.test(url)) ||
    CHECKPOINT_HTML_PATTERNS.some(pattern => pattern.test(page));

  const isLoginPage =
    LOGIN_URL_PATTERNS.some(pattern => pattern.test(url)) ||
    (
      LOGIN_HTML_PATTERNS.some(pattern => pattern.test(page)) &&
      !extractUIDFromHTML(page)
    );

  const isErrorPage =
    !page ||
    /temporarily unavailable|something went wrong|content isn't available/i.test(page);

  let region: string | null = null;

  try {
    region = parseRegion(page) || null;
  } catch {
    region = null;
  }

  return {
    userID: extractUIDFromHTML(page),
    fb_dtsg: extractDTSGFromHTML(page),
    region,
    mqttEndpoint: extractMqttEndpointFromHTML(page),
    irisSeqID: extractIrisSeqIDFromHTML(page),
    clientID: extractMqttClientIDFromHTML(page),
    isLoginPage,
    isCheckpoint,
    isErrorPage
  };
}

/* -------------------------------------------------------------------------- */
/* API login                                                                  */
/* -------------------------------------------------------------------------- */

async function loginViaAPI(
  email: string,
  password: string,
  twoFactor: string | null = null,
  apiBaseUrl: string | null = null,
  apiKey: string | null = null
) {
  return authCore.loginViaAPI(
    email,
    password,
    twoFactor,
    apiBaseUrl,
    apiKey
  );
}

async function tokensViaAPI(
  email: string,
  password: string,
  twoFactor: string | null | undefined = null,
  apiBaseUrl: string | null | undefined = null
) {
  return authCore.tokensViaAPI(
    email,
    password,
    twoFactor ?? null,
    apiBaseUrl ?? null
  );
}

async function tokens(
  username: string,
  password: string,
  twofactor: string | null | undefined = null
) {
  return tokensViaAPI(
    username,
    password,
    twofactor
  );
}

/* -------------------------------------------------------------------------- */
/* Cookie helpers                                                             */
/* -------------------------------------------------------------------------- */

function normalizeCookieHeaderString(
  input: string
): string[] {
  return authCore.normalizeCookieHeaderString(input);
}

function setJarFromPairs(
  targetJar: Loose,
  pairs: string[],
  domain: string
) {
  if (!isFacebookCookieDomain(domain)) {
    throw new Error("Rejected non-Facebook cookie domain");
  }

  return authCore.setJarFromPairs(
    targetJar,
    pairs,
    domain
  );
}

/**
 * Await cookie writes across sync, Promise-based and callback-based jars.
 * The synchronous public helper above is kept unchanged for compatibility.
 */
async function setCookieOnJar(
  targetJar: Loose,
  cookieString: string,
  url: string
): Promise<void> {
  if (
    targetJar &&
    typeof targetJar.setCookieSync === "function"
  ) {
    targetJar.setCookieSync(cookieString, url);
    return;
  }

  const setter = targetJar?.setCookie;

  if (typeof setter !== "function") {
    throw new Error("Cookie jar does not support setCookie or setCookieSync");
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;

    const finish = (error?: unknown) => {
      if (settled) {
        return;
      }

      settled = true;

      if (error) {
        reject(
          error instanceof Error
            ? error
            : new Error(String(error))
        );
      } else {
        resolve();
      }
    };

    const callback = (error?: unknown) => finish(error);

    try {
      let result: unknown;

      if (setter.length >= 4) {
        result = setter.call(
          targetJar,
          cookieString,
          url,
          undefined,
          callback
        );
      } else if (setter.length >= 3) {
        result = setter.call(
          targetJar,
          cookieString,
          url,
          callback
        );
      } else {
        result = setter.call(
          targetJar,
          cookieString,
          url
        );
      }

      if (
        result &&
        typeof (result as Loose).then === "function"
      ) {
        Promise.resolve(result).then(
          () => finish(),
          error => finish(error)
        );
      } else if (setter.length < 3) {
        finish();
      }
    } catch (error) {
      finish(error);
    }
  });
}

async function setJarFromPairsAsync(
  targetJar: Loose,
  pairs: string[],
  domain: string
): Promise<void> {
  if (!isFacebookCookieDomain(domain)) {
    throw new Error("Rejected non-Facebook cookie domain");
  }

  if (!Array.isArray(pairs)) {
    throw new TypeError("Cookie pairs must be an array");
  }

  const normalizedDomain = domain
    .trim()
    .toLowerCase()
    .replace(/^\./, "");

  const host =
    normalizedDomain === "facebook.com"
      ? "www.facebook.com"
      : normalizedDomain;

  const url = `https://${host}/`;
  const expires = new Date(
    Date.now() + 31536e6
  ).toUTCString();

  for (const rawPair of pairs) {
    const pair = String(rawPair || "").trim();
    const separator = pair.indexOf("=");

    if (
      separator <= 0 ||
      !/^[a-zA-Z0-9_-]+$/.test(pair.slice(0, separator).trim())
    ) {
      continue;
    }

    const cookieString =
      `${pair}; expires=${expires}; domain=${domain}; path=/;`;

    await setCookieOnJar(
      targetJar,
      cookieString,
      url
    );
  }
}

function cookieHeaderFromJar(
  targetJar: Loose
): string {
  if (
    !targetJar ||
    typeof targetJar.getCookieStringSync !== "function"
  ) {
    return "";
  }

  /*
   * Use one canonical URL. Combining cookie strings from
   * different hosts can incorrectly merge same-name cookies
   * that belong to different paths or domains.
   */
  try {
    return targetJar.getCookieStringSync(
      "https://www.facebook.com/"
    ) || "";
  } catch (error) {
    logger(
      `COOKIE: Failed to read cookie jar: ${errMsg(error)}`,
      "warn"
    );

    return "";
  }
}

function getUIDFromCookies(
  cookies: Loose[]
): string | null {
  if (!Array.isArray(cookies)) {
    return null;
  }

  /*
   * c_user is the primary logged-in account identifier.
   * i_user can represent an impersonated identity, so it
   * must not take precedence over c_user.
   */
  const candidates = ["c_user", "i_user"];

  for (const name of candidates) {
    const cookie = cookies.find((item: Loose) =>
      item &&
      (item.key === name || item.name === name)
    );

    const uid = normalizeUID(cookie?.value);

    if (uid) {
      return uid;
    }
  }

  return null;
}

async function getUIDFromJar(
  targetJar: Loose
): Promise<string | null> {
  try {
    if (typeof targetJar?.getCookies !== "function") {
      return null;
    }

    const cookies = await targetJar.getCookies(
      "https://www.facebook.com/"
    );

    return getUIDFromCookies(cookies);
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Cookie input normalization                                                 */
/* -------------------------------------------------------------------------- */

function cookieInputToPairs(input: Loose): string[] {
  if (!input) {
    return [];
  }

  if (typeof input === "string") {
    return normalizeCookieHeaderString(input);
  }

  if (Array.isArray(input)) {
    return input
      .map((cookie: Loose) => {
        if (typeof cookie === "string") {
          return cookie;
        }

        if (!cookie || typeof cookie !== "object") {
          return null;
        }

        const key = cookie.key || cookie.name;
        const value = cookie.value;

        if (
          typeof key !== "string" ||
          !/^[a-zA-Z0-9_-]+$/.test(key) ||
          value === undefined ||
          value === null
        ) {
          return null;
        }

        return `${key}=${String(value)}`;
      })
      .filter((value): value is string => Boolean(value));
  }

  if (typeof input === "object") {
    return Object.entries(input)
      .map(([key, value]) => {
        if (
          !/^[a-zA-Z0-9_-]+$/.test(key) ||
          value === undefined ||
          value === null
        ) {
          return null;
        }

        return `${key}=${String(value)}`;
      })
      .filter((value): value is string => Boolean(value));
  }

  return [];
}
/* -------------------------------------------------------------------------- */
/* AppState → Cookie jar                                                       */
/* -------------------------------------------------------------------------- */

async function setJarCookies(
  targetJar: Loose,
  appstate: Loose[]
): Promise<void> {
  if (!Array.isArray(appstate)) {
    throw new TypeError("AppState must be an array");
  }

  if (
    !targetJar ||
    (
      typeof targetJar.setCookie !== "function" &&
      typeof targetJar.setCookieSync !== "function"
    )
  ) {
    throw new Error("Cookie jar does not support setCookie or setCookieSync");
  }

  for (const cookie of appstate) {
    if (!cookie || typeof cookie !== "object") {
      continue;
    }

    const name = cookie.name || cookie.key;
    const value = cookie.value;

    if (
      typeof name !== "string" ||
      !/^[a-zA-Z0-9_-]+$/.test(name) ||
      value === undefined ||
      value === null
    ) {
      continue;
    }

    const cookieDomain =
      cookie.domain || FACEBOOK_COOKIE_DOMAIN;

    if (!isFacebookCookieDomain(cookieDomain)) {
      logger(
        `COOKIE: Rejected cookie with non-Facebook domain: ${String(cookieDomain)}`,
        "warn"
      );
      continue;
    }

    const cookiePath =
      typeof cookie.path === "string" &&
      cookie.path.startsWith("/") &&
      !/[\r\n;]/.test(cookie.path)
        ? cookie.path
        : "/";

    const normalizedDomain =
      String(cookieDomain)
        .trim()
        .toLowerCase()
        .replace(/^\./, "");

    const host =
      normalizedDomain === "facebook.com"
        ? "www.facebook.com"
        : normalizedDomain;

    const cookieParts = [
      `${name}=${String(value)}`,
      `Domain=${cookieDomain}`,
      `Path=${cookiePath}`
    ];

    if (
      cookie.expirationDate !== undefined &&
      cookie.expirationDate !== null
    ) {
      const raw = Number(cookie.expirationDate);

      if (Number.isFinite(raw) && raw > 0) {
        const date = new Date(
          raw < 2_000_000_000
            ? raw * 1000
            : raw
        );

        if (!Number.isNaN(date.getTime())) {
          cookieParts.push(
            `Expires=${date.toUTCString()}`
          );
        }
      }
    }

    if (cookie.secure === true) {
      cookieParts.push("Secure");
    }

    if (cookie.httpOnly === true) {
      cookieParts.push("HttpOnly");
    }

    if (cookie.sameSite) {
      const sameSite = String(cookie.sameSite).toLowerCase();

      if (
        sameSite === "strict" ||
        sameSite === "lax" ||
        sameSite === "none"
      ) {
        cookieParts.push(
          `SameSite=${
            sameSite.charAt(0).toUpperCase() +
            sameSite.slice(1)
          }`
        );
      }
    }

    const cookieString = cookieParts.join("; ");
    const url = `https://${host}${cookiePath}`;

    try {
      await setCookieOnJar(
        targetJar,
        cookieString,
        url
      );
    } catch (error) {
      logger(
        `COOKIE: Failed to install ${name}: ${errMsg(error)}`,
        "warn"
      );
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Session validation                                                         */
/* -------------------------------------------------------------------------- */

function createSessionState(
  html: string,
  cookies: Loose[],
  responseUrl = ""
): SessionState {
  const analysis = analyzeFacebookPage(
    html,
    responseUrl
  );

  const cookieUID = getUIDFromCookies(cookies);
  const htmlUID = analysis.userID;

  if (
    cookieUID &&
    htmlUID &&
    cookieUID !== htmlUID
  ) {
    throw new Error(
      `Facebook session UID mismatch: cookie=${cookieUID}, page=${htmlUID}`
    );
  }

  if (analysis.isCheckpoint) {
    throw new Error(
      "Facebook checkpoint detected; manual account verification may be required"
    );
  }

  if (analysis.isLoginPage) {
    return {
      html,
      cookies,
      userID: null,
      responseUrl
    };
  }

  /*
   * A page UID is stronger evidence than cookies alone.
   * If the HTML contains no UID, a cookie UID is accepted
   * only after a normal Facebook response was received.
   */
  const userID = htmlUID || cookieUID;

  return {
    html,
    cookies,
    userID,
    responseUrl
  };
}

async function readFacebookSession(
  targetJar: Loose,
  html = "",
  responseUrl = ""
): Promise<SessionState> {
  let cookies: Loose[] = [];

  try {
    if (typeof targetJar?.getCookies === "function") {
      cookies = await targetJar.getCookies(
        "https://www.facebook.com/"
      );
    }
  } catch (error) {
    logger(
      `SESSION: Unable to read cookies: ${errMsg(error)}`,
      "warn"
    );
  }

  return createSessionState(
    html,
    Array.isArray(cookies) ? cookies : [],
    responseUrl
  );
}

/* -------------------------------------------------------------------------- */
/* Request timeout and retry                                                   */
/* -------------------------------------------------------------------------- */

async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

  const timeout = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(() => {
      reject(
        new Error(`${label} timed out after ${timeoutMs}ms`)
      );
    }, timeoutMs);
  });

  try {
    return await Promise.race([
      operation,
      timeout
    ]);
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
  }
}

function retryDelay(attempt: number): number {
  const base = 1000;
  const maximum = 12000;

  return Math.min(
    maximum,
    base * Math.pow(2, Math.max(0, attempt - 1))
  );
}

/* -------------------------------------------------------------------------- */
/* Facebook session refresh                                                    */
/* -------------------------------------------------------------------------- */

async function refreshFacebookSession(
  targetJar: Loose,
  globalOptions: Loose,
  attempts = DEFAULT_SESSION_ATTEMPTS
): Promise<SessionState> {
  const maxAttempts = Math.max(
    1,
    Math.min(5, Math.floor(Number(attempts) || 1))
  );

  let lastHtml = "";
  let lastUrl = "";
  let lastError: unknown = null;

  for (
    let attempt = 1;
    attempt <= maxAttempts;
    attempt++
  ) {
    try {
      const response = await withTimeout(
        get(
          "https://www.facebook.com/",
          targetJar,
          null,
          globalOptions
        ).then(saveCookies(targetJar)),
        DEFAULT_REQUEST_TIMEOUT,
        "Facebook session request"
      ) as Loose;

      lastHtml =
        typeof response?.data === "string"
          ? response.data
          : String(response?.data ?? "");

      lastUrl = getResponseUrl(response);

      const analysis = analyzeFacebookPage(
        lastHtml,
        lastUrl
      );

      if (analysis.isCheckpoint) {
        throw new Error(
          "Facebook checkpoint detected during session validation"
        );
      }

      if (analysis.isLoginPage) {
        lastError = new Error(
          "Facebook redirected to the login page"
        );
      } else if (analysis.isErrorPage) {
        lastError = new Error(
          "Facebook returned an empty or error page"
        );
      } else {
        const session = await readFacebookSession(
          targetJar,
          lastHtml,
          lastUrl
        );

        if (session.userID) {
          return session;
        }

        lastError = new Error(
          "Facebook response did not contain a valid account UID"
        );
      }
    } catch (error) {
      lastError = error;

      logger(
        `SESSION: Refresh attempt ${attempt}/${maxAttempts} failed: ${errMsg(error)}`,
        "warn"
      );

      /*
       * A UID mismatch or checkpoint is a security/session
       * integrity failure. Retrying the same cookies cannot
       * safely resolve it.
       */
      const message = errMsg(error);

      if (
        /UID mismatch|checkpoint detected/i.test(message)
      ) {
        throw error;
      }
    }

    if (attempt < maxAttempts) {
      await sleep(retryDelay(attempt));
    }
  }

  if (lastError) {
    logger(
      `SESSION: Facebook session could not be validated: ${errMsg(lastError)}`,
      "warn"
    );
  }

  /*
   * Return the observed response and cookies for diagnosis.
   * No userID is fabricated when validation failed.
   */
  let cookies: Loose[] = [];

  try {
    if (typeof targetJar?.getCookies === "function") {
      cookies = await targetJar.getCookies(
        "https://www.facebook.com/"
      );
    }
  } catch {
    cookies = [];
  }

  return {
    html: lastHtml,
    cookies: Array.isArray(cookies) ? cookies : [],
    userID: null,
    responseUrl: lastUrl
  };
}
/* -------------------------------------------------------------------------- */
/* Database AppState backup                                                   */
/* -------------------------------------------------------------------------- */

let uniqueIndexEnsured = false;
let uniqueIndexPromise: Promise<boolean> | null = null;

function getBackupModel(): Loose | null {
  try {
    if (
      !models ||
      !models.sequelize ||
      !models.Sequelize
    ) {
      return null;
    }

    const sequelize = models.sequelize;

    if (typeof sequelize.define !== "function") {
      return null;
    }

    if (sequelize.models?.AppStateBackup) {
      return sequelize.models.AppStateBackup;
    }

    const dialect =
      typeof sequelize.getDialect === "function"
        ? sequelize.getDialect()
        : "sqlite";

    const LongText =
      dialect === "mysql" ||
      dialect === "mariadb"
        ? DataTypes.TEXT("long")
        : DataTypes.TEXT;

    return sequelize.define(
      "AppStateBackup",
      {
        id: {
          type: DataTypes.INTEGER,
          primaryKey: true,
          autoIncrement: true
        },

        userID: {
          type: DataTypes.STRING,
          allowNull: false
        },

        type: {
          type: DataTypes.STRING,
          allowNull: false
        },

        data: {
          type: LongText,
          allowNull: false
        }
      },
      {
        tableName: "app_state_backups",
        timestamps: true,
        indexes: [
          {
            unique: true,
            fields: ["userID", "type"],
            name: "app_state_user_type_unique"
          }
        ]
      }
    );
  } catch (error) {
    logger(
      `SESSION: Failed to initialize backup model: ${errMsg(error)}`,
      "warn"
    );

    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Unique backup index                                                        */
/* -------------------------------------------------------------------------- */

async function ensureUniqueIndex(
  sequelize: Loose
): Promise<boolean> {
  if (uniqueIndexEnsured) {
    return true;
  }

  if (uniqueIndexPromise) {
    return uniqueIndexPromise;
  }

  uniqueIndexPromise = (async () => {
    try {
      if (
        !sequelize ||
        typeof sequelize.getQueryInterface !== "function"
      ) {
        return false;
      }

      const queryInterface =
        sequelize.getQueryInterface();

      /*
       * Check existing indexes first. This avoids treating
       * "index already exists" as a failed initialization.
       */
      if (typeof queryInterface.showIndex === "function") {
        try {
          const indexes = await queryInterface.showIndex(
            "app_state_backups"
          );

          const existing = Array.isArray(indexes)
            ? indexes.find((index: Loose) => {
                const fields = Array.isArray(index.fields)
                  ? index.fields.map((field: Loose) =>
                      typeof field === "string"
                        ? field
                        : field?.attribute || field?.name
                    )
                  : [];

                return (
                  index.unique === true &&
                  fields.includes("userID") &&
                  fields.includes("type")
                );
              })
            : null;

          if (existing) {
            uniqueIndexEnsured = true;
            return true;
          }
        } catch {
          /*
           * Some dialects may not support showIndex.
           * Continue with addIndex.
           */
        }
      }

      await queryInterface.addIndex(
        "app_state_backups",
        ["userID", "type"],
        {
          unique: true,
          name: "app_state_user_type_unique"
        }
      );

      uniqueIndexEnsured = true;
      return true;
    } catch (error) {
      logger(
        `SESSION: Unique backup index could not be ensured: ${errMsg(error)}`,
        "warn"
      );

      return false;
    } finally {
      uniqueIndexPromise = null;
    }
  })();

  return uniqueIndexPromise;
}

/* -------------------------------------------------------------------------- */
/* Atomic backup upsert                                                       */
/* -------------------------------------------------------------------------- */

async function upsertBackup(
  Model: Loose,
  userID: Loose,
  type: string,
  data: string
): Promise<void> {
  const normalizedUserID = normalizeUID(userID);

  if (!normalizedUserID) {
    throw new Error(
      "Cannot save backup without a valid account UID"
    );
  }

  if (
    typeof type !== "string" ||
    !type.trim()
  ) {
    throw new Error("Backup type is required");
  }

  const values = {
    userID: normalizedUserID,
    type: type.trim(),
    data
  };

  /*
   * Sequelize upsert uses the unique constraint to perform
   * an insert-or-update operation without a find/create race.
   */
  if (typeof Model.upsert === "function") {
    await Model.upsert(values);
    return;
  }

  /*
   * Compatibility fallback for unusual Sequelize model
   * implementations that do not expose upsert.
   */
  const existing = await Model.findOne({
    where: {
      userID: normalizedUserID,
      type: values.type
    }
  });

  if (existing) {
    await existing.update({ data });
    return;
  }

  await Model.create(values);
}

/* -------------------------------------------------------------------------- */
/* Save AppState backup                                                       */
/* -------------------------------------------------------------------------- */

async function backupAppStateSQL(
  targetJar: Loose,
  userID: Loose
): Promise<void> {
  try {
    const normalizedUserID = normalizeUID(userID);

    if (!normalizedUserID) {
      logger(
        "SESSION: Backup skipped because account UID is invalid",
        "warn"
      );
      return;
    }

    const Model = getBackupModel();

    if (!Model || !models?.sequelize) {
      logger(
        "SESSION: Backup skipped because database is unavailable",
        "warn"
      );
      return;
    }

    await Model.sync();

    const indexReady = await ensureUniqueIndex(
      models.sequelize
    );

    if (!indexReady) {
      logger(
        "SESSION: Unique index unavailable; backup will use compatibility fallback",
        "warn"
      );
    }

    const appState = getAppState(targetJar);
    const cookieHeader = cookieHeaderFromJar(targetJar);

    if (
      !Array.isArray(appState) ||
      appState.length === 0
    ) {
      logger(
        "SESSION: AppState backup skipped because cookie jar is empty",
        "warn"
      );
      return;
    }

    await upsertBackup(
      Model,
      normalizedUserID,
      "appstate",
      JSON.stringify(appState)
    );

    if (cookieHeader) {
      await upsertBackup(
        Model,
        normalizedUserID,
        "cookie",
        cookieHeader
      );
    }

    logger(
      `SESSION: Backup saved for UID ${normalizedUserID}`,
      "info"
    );
  } catch (error) {
    /*
     * Database backup is optional. A database outage must
     * never invalidate an otherwise verified Facebook login.
     */
    logger(
      `SESSION: Backup failed: ${errMsg(error)}`,
      "warn"
    );
  }
}

/* -------------------------------------------------------------------------- */
/* Database backup retrieval                                                  */
/* -------------------------------------------------------------------------- */

async function getLatestBackup(
  userID: Loose,
  type: string
): Promise<string | null> {
  try {
    const normalizedUserID = normalizeUID(userID);

    if (!normalizedUserID) {
      return null;
    }

    const Model = getBackupModel();

    if (!Model) {
      return null;
    }

    const row = await Model.findOne({
      where: {
        userID: normalizedUserID,
        type
      }
    });

    if (!row) {
      return null;
    }

    const data = (row as Loose).data;

    return typeof data === "string"
      ? data
      : null;
  } catch (error) {
    logger(
      `SESSION: Failed to read ${type} backup: ${errMsg(error)}`,
      "warn"
    );

    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Restore session from database                                              */
/* -------------------------------------------------------------------------- */

async function hydrateJarFromDB(
  targetJar: Loose,
  userID?: Loose,
  globalOptions: Loose = {}
): Promise<boolean> {
  /*
   * Never restore an arbitrary "latest" backup when the
   * account UID is unknown. That could load another user's
   * Facebook session into this login attempt.
   */
  const normalizedUserID = normalizeUID(userID);

  if (!normalizedUserID) {
    logger(
      "SESSION: Database restore skipped because account UID is unknown",
      "warn"
    );
    return false;
  }

  try {
    const cookieBackup = await getLatestBackup(
      normalizedUserID,
      "cookie"
    );

    const appStateBackup = await getLatestBackup(
      normalizedUserID,
      "appstate"
    );

    /* ----------------------------- Cookie first -------------------------- */

    if (cookieBackup) {
      try {
        const pairs = normalizeCookieHeaderString(
          cookieBackup
        );

        if (pairs.length > 0) {
          await setJarFromPairsAsync(
            targetJar,
            pairs,
            FACEBOOK_COOKIE_DOMAIN
          );

          const session = await refreshFacebookSession(
            targetJar,
            globalOptions,
            1
          );

          if (
            session.userID === normalizedUserID
          ) {
            logger(
              `SESSION: Restored cookie backup for UID ${normalizedUserID}`,
              "info"
            );
            return true;
          }

          if (
            session.userID &&
            session.userID !== normalizedUserID
          ) {
            logger(
              "SESSION: Cookie backup belongs to a different account; rejecting it",
              "warn"
            );
          }
        }
      } catch (error) {
        logger(
          `SESSION: Cookie backup rejected: ${errMsg(error)}`,
          "warn"
        );
      }
    }

    /* ----------------------------- AppState ------------------------------- */

    if (appStateBackup) {
      try {
        const parsed: unknown = JSON.parse(
          appStateBackup
        );

        if (!Array.isArray(parsed)) {
          throw new Error(
            "AppState backup is not a JSON array"
          );
        }

        await setJarCookies(
          targetJar,
          parsed as Loose[]
        );

        const session = await refreshFacebookSession(
          targetJar,
          globalOptions,
          1
        );

        if (
          session.userID === normalizedUserID
        ) {
          logger(
            `SESSION: Restored AppState backup for UID ${normalizedUserID}`,
            "info"
          );
          return true;
        }

        if (
          session.userID &&
          session.userID !== normalizedUserID
        ) {
          logger(
            "SESSION: AppState backup belongs to a different account; rejecting it",
            "warn"
          );
        }
      } catch (error) {
        logger(
          `SESSION: Invalid AppState backup: ${errMsg(error)}`,
          "warn"
        );
      }
    }

    return false;
  } catch (error) {
    logger(
      `SESSION: Database restore failed: ${errMsg(error)}`,
      "warn"
    );

    return false;
  }
}
/* -------------------------------------------------------------------------- */
/* API cookie installation                                                    */
/* -------------------------------------------------------------------------- */

async function installApiCookies(
  targetJar: Loose,
  response: Loose
): Promise<number> {
  if (!response || typeof response !== "object") {
    return 0;
  }

  let pairs: string[] = [];

  if (response.cookies) {
    pairs = cookieInputToPairs(response.cookies);
  }

  if (!pairs.length && response.cookie) {
    pairs = cookieInputToPairs(response.cookie);
  }

  if (!pairs.length && response.appState) {
    pairs = cookieInputToPairs(response.appState);
  }

  if (!pairs.length) {
    return 0;
  }

  await setJarFromPairsAsync(
    targetJar,
    pairs,
    FACEBOOK_COOKIE_DOMAIN
  );

  return pairs.length;
}

/* -------------------------------------------------------------------------- */
/* API login                                                                  */
/* -------------------------------------------------------------------------- */

async function performApiLogin(
  targetJar: Loose,
  email: string,
  password: string,
  twoFactor: string | null,
  globalOptions: Loose
): Promise<SessionState> {
  if (!email || !password) {
    throw new Error(
      "Missing credentials for auto-login"
    );
  }

  logger(
    "AUTH: Starting API login",
    "info"
  );

  const response: Loose = await tokens(
    email,
    password,
    twoFactor
  );

  if (
    !response ||
    response.status !== true
  ) {
    throw new Error(
      response?.message ||
      "API login failed: incomplete response"
    );
  }

  const installed = await installApiCookies(
    targetJar,
    response
  );

  if (!installed) {
    throw new Error(
      "API login returned no usable Facebook cookies"
    );
  }

  const session = await refreshFacebookSession(
    targetJar,
    globalOptions,
    DEFAULT_SESSION_ATTEMPTS
  );

  if (!session.userID) {
    throw new Error(
      "API login returned cookies, but Facebook did not validate the session"
    );
  }

  const expectedUID =
    normalizeUID(
      response.userID ||
      response.uid ||
      response.id
    );

  if (
    expectedUID &&
    expectedUID !== session.userID
  ) {
    throw new Error(
      `API login UID mismatch: expected=${expectedUID}, actual=${session.userID}`
    );
  }

  logger(
    `AUTH: API login validated, UID=${session.userID}`,
    "success"
  );

  return session;
}

/* -------------------------------------------------------------------------- */
/* Automatic session recovery                                                 */
/* -------------------------------------------------------------------------- */

async function tryAutoLoginIfNeeded(
  currentHtml: Loose,
  currentCookies: Loose,
  globalOptions: Loose,
  targetJar: Loose,
  hadAppStateInput = false
): Promise<SessionState> {
  const html =
    typeof currentHtml === "string"
      ? currentHtml
      : "";

  /*
   * First validate the current response.
   */
  let currentSession: SessionState;

  try {
    currentSession = await readFacebookSession(
      targetJar,
      html,
      ""
    );
  } catch (error) {
    throw new Error(
      `Current session integrity check failed: ${errMsg(error)}`
    );
  }

  if (currentSession.userID) {
    return currentSession;
  }

  logger(
    "AUTH: Current session is invalid; starting recovery",
    "warn"
  );

  /* ---------------------------------------------------------------------- */
  /* 1. Recheck supplied AppState                                           */
  /* ---------------------------------------------------------------------- */

  if (hadAppStateInput) {
    try {
      const session = await refreshFacebookSession(
        targetJar,
        globalOptions,
        2
      );

      if (session.userID) {
        logger(
          `AUTH: Supplied AppState validated, UID=${session.userID}`,
          "info"
        );

        return session;
      }
    } catch (error) {
      logger(
        `AUTH: Supplied AppState validation failed: ${errMsg(error)}`,
        "warn"
      );
    }
  }

  /* ---------------------------------------------------------------------- */
  /* 2. Restore the matching account backup                                 */
  /* ---------------------------------------------------------------------- */

  const cookieUID =
    getUIDFromCookies(
      Array.isArray(currentCookies)
        ? currentCookies
        : []
    );

  const restoreUID =
    cookieUID ||
    await getUIDFromJar(targetJar);

  if (restoreUID) {
    const restored = await hydrateJarFromDB(
      targetJar,
      restoreUID,
      globalOptions
    );

    if (restored) {
      const session = await refreshFacebookSession(
        targetJar,
        globalOptions,
        2
      );

      if (
        session.userID === restoreUID
      ) {
        logger(
          `AUTH: Database session restored, UID=${session.userID}`,
          "success"
        );

        return session;
      }
    }
  } else {
    logger(
      "AUTH: Skipping database restore because the account UID is unknown",
      "warn"
    );
  }

  /* ---------------------------------------------------------------------- */
  /* 3. Credentials-based login                                             */
  /* ---------------------------------------------------------------------- */

  if (
    config.autoLogin === false ||
    String(config.autoLogin).toLowerCase() === "false"
  ) {
    throw new Error(
      "AppState expired — Auto-login is disabled"
    );
  }

  const email =
    config.credentials?.email ||
    config.email;

  const password =
    config.credentials?.password ||
    config.password;

  const twoFactor =
    config.credentials?.twofactor ||
    config.twofactor ||
    null;

  if (!email || !password) {
    throw new Error(
      "Missing credentials for auto-login (email/password not configured)"
    );
  }

  return performApiLogin(
    targetJar,
    String(email),
    String(password),
    twoFactor ? String(twoFactor) : null,
    globalOptions
  );
}

/* -------------------------------------------------------------------------- */
/* Login context                                                              */
/* -------------------------------------------------------------------------- */

function createLoginContext(
  globalOptions: Loose
) {
  const ctx = {
    globalOptions,
    options: globalOptions,
    reconnectAttempts: 0,

    bypassAutomation: async function (
      response: Loose,
      targetJar: Loose
    ) {
      /*
       * Do not bypass Facebook checkpoint or security
       * verification. Detect it and leave the response
       * available to the caller.
       */
      try {
        if (!response) {
          return response;
        }

        const responseUrl =
          getResponseUrl(response);

        const html =
          typeof response.data === "string"
            ? response.data
            : "";

        const analysis = analyzeFacebookPage(
          html,
          responseUrl
        );

        if (analysis.isCheckpoint) {
          logger(
            "AUTH: Facebook checkpoint detected",
            "warn"
          );

          return response;
        }

        /*
         * Synchronize cookie state after a normal
         * Facebook response.
         */
        if (
          targetJar &&
          typeof targetJar.getCookies === "function"
        ) {
          await targetJar.getCookies(
            "https://www.facebook.com/"
          );
        }

        return response;
      } catch (error) {
        logger(
          `AUTH: Response processing warning: ${errMsg(error)}`,
          "warn"
        );

        return response;
      }
    }
  } as Loose;

  return ctx;
}

/* -------------------------------------------------------------------------- */
/* Manual API login                                                           */
/* -------------------------------------------------------------------------- */

function makeLogin(
  targetJar: Loose,
  email: Loose,
  password: Loose,
  globalOptions: Loose
) {
  return async function () {
    const username =
      email ||
      config.credentials?.email;

    const secret =
      password ||
      config.credentials?.password;

    const twoFactor =
      config.credentials?.twofactor ||
      null;

    if (!username || !secret) {
      throw new Error(
        "Missing email/password"
      );
    }

    return performApiLogin(
      targetJar,
      String(username),
      String(secret),
      twoFactor ? String(twoFactor) : null,
      globalOptions
    );
  };
}
/* -------------------------------------------------------------------------- */
/* Main login helper                                                          */
/* -------------------------------------------------------------------------- */

function loginHelper(
  appState: Loose,
  Cookie: Loose,
  email: Loose,
  password: Loose,
  globalOptions: Loose,
  callback: (
    error: Loose | null,
    api?: Loose
  ) => void
) {
  const ui = logger as Loose;

  const loginFlow = {
    spinner: null as Loose
  };

  let callbackCalled = false;

  const finish = (
    error: Loose | null,
    api?: Loose
  ) => {
    if (callbackCalled) {
      return;
    }

    callbackCalled = true;

    try {
      callback(error, api);
    } catch (callbackError) {
      logger(
        `AUTH: Login callback error: ${errMsg(callbackError)}`,
        "error"
      );
    }
  };

  const run = async () => {
    if (typeof ui.showBanner === "function") {
      try {
        await ui.showBanner();
      } catch {
        // Banner is cosmetic.
      }
    }

    /* -------------------------------------------------------------------- */
    /* 1. Prepare AppState                                                  */
    /* -------------------------------------------------------------------- */

    let appStateInput: Loose = appState;

    let userIDFromAppState: string | null = null;

    if (Array.isArray(appStateInput)) {
      const userCookie = appStateInput.find(
        (cookie: Loose) =>
          cookie &&
          (
            cookie.key === "c_user" ||
            cookie.name === "c_user"
          )
      );

      if (userCookie && isValidUID(userCookie.value)) {
        userIDFromAppState = String(userCookie.value);
      }

      /*
       * Normalize name -> key without modifying
       * the original AppState array.
       */
      appStateInput = appStateInput.map(
        (cookie: Loose) => {
          if (
            !cookie ||
            typeof cookie !== "object"
          ) {
            return cookie;
          }

          if (cookie.name && !cookie.key) {
            return {
              ...cookie,
              key: cookie.name
            };
          }

          return cookie;
        }
      );
    }

    if (typeof appStateInput === "string") {
      try {
        const parsed = JSON.parse(appStateInput);

        if (Array.isArray(parsed)) {
          appStateInput = parsed;
        }
      } catch {
        /*
         * A non-JSON string may be a Cookie header.
         */
        const pairs = normalizeCookieHeaderString(
          appStateInput
        );

        if (pairs.length) {
          appStateInput = pairs
            .map(pair => {
              const index = pair.indexOf("=");

              if (index <= 0) {
                return null;
              }

              return {
                key: pair.slice(0, index),
                value: pair.slice(index + 1),
                domain: FACEBOOK_COOKIE_DOMAIN,
                path: "/"
              };
            })
            .filter(Boolean);
        }
      }
    }

    /* -------------------------------------------------------------------- */
    /* 2. Install supplied cookies                                          */
    /* -------------------------------------------------------------------- */

    if (
      Array.isArray(appStateInput) &&
      appStateInput.length
    ) {
      await setJarCookies(
        jar,
        appStateInput
      );

      logger(
        `AUTH: Loaded ${appStateInput.length} AppState cookies`,
        "info"
      );
    }

    if (Cookie) {
      const cookiePairs = cookieInputToPairs(Cookie);

      if (cookiePairs.length) {
        await setJarFromPairsAsync(
          jar,
          cookiePairs,
          FACEBOOK_COOKIE_DOMAIN
        );

        logger(
          `AUTH: Loaded ${cookiePairs.length} Cookie values`,
          "info"
        );
      }
    }

    /* -------------------------------------------------------------------- */
    /* 3. Initial session check                                             */
    /* -------------------------------------------------------------------- */

    if (typeof ui.startSpinner === "function") {
      try {
        loginFlow.spinner = await ui.startSpinner(
          "fca: Checking session status..."
        );
      } catch {
        loginFlow.spinner = null;
      }
    }

    let session: SessionState = {
      html: "",
      cookies: [],
      userID: null
    };

    try {
      session = await refreshFacebookSession(
        jar,
        globalOptions,
        DEFAULT_SESSION_ATTEMPTS
      );
    } catch (error) {
      logger(
        `AUTH: Initial session check failed: ${errMsg(error)}`,
        "warn"
      );
    }

    /* -------------------------------------------------------------------- */
    /* 4. Recover expired session                                           */
    /* -------------------------------------------------------------------- */

    if (!session.userID) {
      logger(
        "AUTH: No valid session found, starting recovery",
        "warn"
      );

      session = await tryAutoLoginIfNeeded(
        session.html,
        session.cookies,
        globalOptions,
        jar,
        Boolean(
          appStateInput ||
          Cookie
        )
      );
    }

    if (!session.userID) {
      throw new Error(
        "Unable to establish a valid Facebook session"
      );
    }

    /* -------------------------------------------------------------------- */
    /* 5. Final validation                                                  */
    /* -------------------------------------------------------------------- */

    const finalResponse = await withTimeout(
      get(
        "https://www.facebook.com/",
        jar,
        null,
        globalOptions
      ).then(saveCookies(jar)),
      DEFAULT_REQUEST_TIMEOUT,
      "Final Facebook session validation"
    ) as Loose;

    const finalHtml =
      typeof finalResponse?.data === "string"
        ? finalResponse.data
        : String(finalResponse?.data ?? "");

    const finalUrl = getResponseUrl(finalResponse);

    const finalSession = await readFacebookSession(
      jar,
      finalHtml,
      finalUrl
    );

    if (!finalSession.userID) {
      throw new Error(
        "Final Facebook session validation failed"
      );
    }

    if (finalSession.userID !== session.userID) {
      throw new Error(
        `Final session UID mismatch: initial=${session.userID}, final=${finalSession.userID}`
      );
    }

    session = finalSession;

    const html = session.html;
    const cookies = session.cookies;
    const userID = session.userID;

    if (!userID) {
      throw new Error(
        "Login validation failed - no valid userID"
      );
    }

    /* -------------------------------------------------------------------- */
    /* 6. Analyze Facebook response                                         */
    /* -------------------------------------------------------------------- */

    const pageAnalysis = analyzeFacebookPage(
      html,
      session.responseUrl || ""
    );

    if (pageAnalysis.isCheckpoint) {
      throw new Error(
        "Facebook checkpoint detected"
      );
    }

    if (pageAnalysis.isLoginPage) {
      throw new Error(
        "Facebook returned a login page after authentication"
      );
    }

    const mqttEndpoint =
      pageAnalysis.mqttEndpoint || undefined;

    const region =
      pageAnalysis.region || "PRN";

    const fb_dtsg =
      pageAnalysis.fb_dtsg || undefined;

    const irisSeqID =
      pageAnalysis.irisSeqID || undefined;

    const mqttClientID =
      pageAnalysis.clientID || "";

    const regionInfo = REGION_MAP.get(region);

    logger(
      regionInfo
        ? `REGION: ${region} (${regionInfo.name})`
        : `REGION: ${region}`,
      "info"
    );

    /* -------------------------------------------------------------------- */
    /* 7. Account information                                               */
    /* -------------------------------------------------------------------- */

    try {
      const userDataMatch = html.match(
        /\["CurrentUserInitialData",\[\],({.*?}),\d+\]/
      );

      if (userDataMatch?.[1]) {
        const info = JSON.parse(userDataMatch[1]);

        if (
          normalizeUID(info?.USER_ID) &&
          String(info.USER_ID) === userID
        ) {
          logger(
            `ACCOUNT: ${info.NAME || "Unknown"} (${userID})`,
            "info"
          );
        } else {
          logger(
            `ACCOUNT: UID=${userID}`,
            "info"
          );
        }
      } else {
        logger(
          `ACCOUNT: UID=${userID}`,
          "info"
        );
      }
    } catch {
      logger(
        `ACCOUNT: UID=${userID}`,
        "info"
      );
    }

    /* -------------------------------------------------------------------- */
    /* 8. Save valid session                                                 */
    /* -------------------------------------------------------------------- */

    await backupAppStateSQL(
      jar,
      userID
    );

    /* -------------------------------------------------------------------- */
    /* 9. Database connection                                                */
    /* -------------------------------------------------------------------- */

    Promise.resolve()
      .then(async () => {
        if (
          models?.sequelize &&
          typeof models.sequelize.authenticate === "function"
        ) {
          await models.sequelize.authenticate();
        }

        if (
          models &&
          typeof models.syncAll === "function"
        ) {
          await models.syncAll();
        }
      })
      .catch(error => {
        logger(
          `Database initialization warning: ${errMsg(error)}`,
          "warn"
        );
      });

    /* -------------------------------------------------------------------- */
    /* 10. FCA state                                                        */
    /* -------------------------------------------------------------------- */

    const emitter = new EventEmitter();

    const ctxMain = createFcaState({
      userID,
      jar,
      globalOptions,
      lastSeqId: irisSeqID,
      mqttEndpoint,
      region,
      fb_dtsg,

      clientID: (
        (
          Math.random() * 2147483648
        ) | 0
      ).toString(16),

      clientId: mqttClientID,

      emitter,

      bypassAutomation: async (
        response: Loose,
        targetJar: Loose
      ) => {
        const ctx = createLoginContext(
          globalOptions
        );

        return ctx.bypassAutomation(
          response,
          targetJar
        );
      }
    });
    /* -------------------------------------------------------------------- */
/* 11. Automatic login callback                                         */
/* -------------------------------------------------------------------- */

    ctxMain.performAutoLogin = async () => {
      try {
        const username =
          config.credentials?.email ||
          email;

        const secret =
          config.credentials?.password ||
          password;

        const twoFactor =
          config.credentials?.twofactor ||
          null;

        if (!username || !secret) {
          return false;
        }

        const recovered = await performApiLogin(
          jar,
          String(username),
          String(secret),
          twoFactor ? String(twoFactor) : null,
          globalOptions
        );

        if (!recovered.userID) {
          return false;
        }

        /*
         * Do not leave the FCA context pointing at
         * the old account/session after re-login.
         */
        if (recovered.userID !== ctxMain.userID) {
          throw new Error(
            `Re-login UID mismatch: old=${ctxMain.userID}, new=${recovered.userID}`
          );
        }

        ctxMain.userID = recovered.userID;
        ctxMain.jar = jar;

        if (recovered.responseUrl) {
          ctxMain.lastResponseUrl =
            recovered.responseUrl;
        }

        if (recovered.html) {
          const analysis = analyzeFacebookPage(
            recovered.html,
            recovered.responseUrl || ""
          );

          if (analysis.fb_dtsg) {
            ctxMain.fb_dtsg = analysis.fb_dtsg;
          }

          if (analysis.mqttEndpoint) {
            ctxMain.mqttEndpoint =
              analysis.mqttEndpoint;
          }

          if (analysis.region) {
            ctxMain.region = analysis.region;
          }

          if (analysis.irisSeqID) {
            ctxMain.lastSeqId =
              analysis.irisSeqID;
          }
        }

        await backupAppStateSQL(
          jar,
          recovered.userID
        );

        return true;
      } catch (error) {
        logger(
          `AUTH: Automatic re-login failed: ${errMsg(error)}`,
          "warn"
        );

        return false;
      }
    };

/* -------------------------------------------------------------------- */
/* 12. API facade                                                        */
/* -------------------------------------------------------------------- */

    const api = createApiFacade({
      globalOptions,
      jar,
      userID,
      emitter,
      setOptions,
      getAppState,
      cookieHeaderFromJar,
      getLatestBackup
    }) as Loose;

    const defaultFuncs = makeDefaults(
      html,
      userID,
      ctxMain
    );

/* -------------------------------------------------------------------- */
/* 13. Realtime database updates                                         */
/* -------------------------------------------------------------------- */

    try {
      attachThreadUpdater(
        ctxMain,
        models,
        logger
      );
    } catch (error) {
      logger(
        `Realtime updater initialization failed: ${errMsg(error)}`,
        "warn"
      );
    }

    try {
      attachThreadInfoRealtimeSync(
        ctxMain,
        models,
        logger,
        api
      );
    } catch (error) {
      logger(
        `Thread realtime sync initialization failed: ${errMsg(error)}`,
        "warn"
      );
    }

/* -------------------------------------------------------------------- */
/* 14. Remote control                                                    */
/* -------------------------------------------------------------------- */

    let remote: Loose = null;

    try {
      if (config?.remoteControl?.enabled) {
        remote = createRemoteClient(
          api,
          ctxMain,
          config.remoteControl
        );
      }
    } catch (error) {
      logger(
        `Remote control initialization failed: ${errMsg(error)}`,
        "warn"
      );
    }

    if (remote) {
      api.remote = remote;
    }

/* -------------------------------------------------------------------- */
/* 15. Legacy FCA API                                                    */
/* -------------------------------------------------------------------- */

    const legacyResult = attachLegacyApiSurface(
      api,
      defaultFuncs,
      ctxMain,
      logger
    );

    const {
      loaded,
      skipped,
      namespaces
    } = legacyResult;

    try {
      if (
        typeof ui.runMethodLoadProgress === "function"
      ) {
        await ui.runMethodLoadProgress(loaded);
      }
    } catch {
      // UI progress is optional.
    }

/* -------------------------------------------------------------------- */
/* 16. Client facade                                                     */
/* -------------------------------------------------------------------- */

    const client = attachClientFacade(
      api,
      namespaces
    );

    ctxMain.client = client;

    logger(
      `READY: Loaded ${loaded} API methods${
        skipped
          ? `, skipped ${skipped} duplicates`
          : ""
      }`,
      "success"
    );

/* -------------------------------------------------------------------- */
/* 17. MQTT compatibility                                                */
/* -------------------------------------------------------------------- */

    try {
      ctxMain._fbDtsgRefreshInterval =
        attachMqttCompatibility(
          api,
          {
            logger,
            refreshIntervalMs: 86400000,
            context: ctxMain
          }
        );
    } catch (error) {
      logger(
        `MQTT compatibility initialization failed: ${errMsg(error)}`,
        "warn"
      );
    }

/* -------------------------------------------------------------------- */
/* 18. Login success                                                     */
/* -------------------------------------------------------------------- */

    try {
      if (
        typeof ui.persistLoginSuccess === "function"
      ) {
        ui.persistLoginSuccess(
          loginFlow.spinner
        );
      } else if (
        loginFlow.spinner &&
        typeof loginFlow.spinner.succeed === "function"
      ) {
        loginFlow.spinner.succeed(
          "fca: Login successful!"
        );
      }
    } catch {
      // Ignore UI errors.
    }

    loginFlow.spinner = null;

    logger(
      `AUTH: Login successful! UID=${userID}`,
      "success"
    );

    return api;
  };

/* -------------------------------------------------------------------------- */
/* Login execution                                                            */
/* -------------------------------------------------------------------------- */

  (async () => {
    try {
      const api = await run();

      finish(null, api);
    } catch (error) {
      try {
        if (
          typeof ui.persistLoginFail === "function"
        ) {
          ui.persistLoginFail(
            loginFlow.spinner
          );
        } else if (
          loginFlow.spinner &&
          typeof loginFlow.spinner.fail === "function"
        ) {
          loginFlow.spinner.fail(
            `fca: Login failed - ${errMsg(error)}`
          );
        }
      } catch {
        // Ignore UI errors.
      }

      loginFlow.spinner = null;

      logger(
        `AUTH: Login failed - ${errMsg(error)}`,
        "error"
      );

      finish(error);
    }
  })();
}

/* -------------------------------------------------------------------------- */
/* Exports                                                                    */
/* -------------------------------------------------------------------------- */

const exported = Object.assign(
  loginHelper,
  {
    loginHelper,
    tokensViaAPI,
    loginViaAPI,
    tokens,
    normalizeCookieHeaderString,
    setJarFromPairs
  }
);

export default exported;
