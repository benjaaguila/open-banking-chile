import type { Frame, Page } from "puppeteer-core";
import type { BankMovement, BankScraper, CreditCardBalance, ScrapeResult, ScraperOptions } from "../types.js";
import { MOVEMENT_SOURCE } from "../types.js";
import { deduplicateMovements, closePopups, delay, normalizeDate, parseChileanAmount } from "../utils.js";
import { createInterceptor } from "../intercept.js";
import { runScraper } from "../infrastructure/scraper-runner.js";
import type { BrowserSession } from "../infrastructure/browser.js";
import { fillRut, fillPassword, clickSubmit, detectLoginError } from "../actions/login.js";
import { detect2FA, waitFor2FA } from "../actions/two-factor.js";
import { clickByText, clickSidebarItem, dismissBanners, clickWidget } from "../actions/navigation.js";
import { extractAccountMovements } from "../actions/extraction.js";
import { paginateAndExtract } from "../actions/pagination.js";
import { extractBalance } from "../actions/balance.js";
import { clickTcTab, extractCreditCardMovements } from "../actions/credit-card.js";

// ─── Santander-specific constants ────────────────────────────────────

const BANK_URL = "https://banco.santander.cl/personas";

// ─── API endpoint prefixes ───────────────────────────────────────
const SANTANDER_CHECKING_API_PREFIX =
  "https://openbanking.santander.cl/account_balances_transactions_and_withholdings_retail/v1/current-accounts/transactions";
const SANTANDER_CC_API_PREFIX =
  "https://api-dsk.santander.cl/perdsk/tarjetasDeCredito/consultaUltimosMovimientos";
const SANTANDER_CC_BILLED_API_PREFIX =
  "https://api-dsk.santander.cl/perdsk/tarjetasDeCredito/estadoCuentaNacional";
/** Product summary loaded on the private home: includes credit cards with masked PAN and limits */
const SANTANDER_PRODUCTS_API_PREFIX =
  "https://api-dsk.santander.cl/perdsk/datosCliente/cruceProductosOnline";
/** Card list loaded on "Mis Tarjetas de Crédito": includes the commercial card name */
const SANTANDER_CARDS_API_PREFIX =
  "https://openbanking.santander.cl/card_authorization/card_authorization/v1/cards/card_devices_management";

// ─── API response normalizers ────────────────────────────────────

interface SantanderCheckingApiMovement {
  transactionDate: string; // "2026-03-19"
  movementAmount: string; // "00000010000000-" (centavos, trailing - = debit)
  chargePaymentFlag: string; // "D" = debit, "H" = haber/credit
  observation: string;
  expandedCode: string;
  newBalance?: string;
}

export function normalizeSantanderCheckingApiMovements(captures: unknown[]): BankMovement[] {
  const movements: BankMovement[] = [];
  for (const capture of captures) {
    const obj = capture as { movements?: SantanderCheckingApiMovement[] };
    const list = obj?.movements;
    if (!Array.isArray(list)) continue;
    for (const m of list) {
      const digits = m.movementAmount.replace(/[^0-9]/g, "");
      const raw = parseInt(digits, 10);
      if (!raw || isNaN(raw)) continue;
      const clp = raw / 100;
      const isDebit = m.chargePaymentFlag === "D" || m.movementAmount.endsWith("-");
      const amount = isDebit ? -clp : clp;
      const description = (m.observation?.trim() || m.expandedCode?.trim() || "").trim();
      let balance = 0;
      if (m.newBalance) {
        const balDigits = m.newBalance.replace(/[^0-9]/g, "");
        balance = Math.round(parseInt(balDigits, 10) / 100);
      }
      movements.push({
        date: normalizeDate(m.transactionDate),
        description,
        amount,
        balance,
        source: MOVEMENT_SOURCE.account,
      });
    }
  }
  return movements;
}

interface SantanderCcApiMovement {
  Fecha: string; // "18/01/2026"
  Comercio: string;
  Descripcion: string;
  Importe: string; // "3.990" (Chilean thousands)
  IndicadorDebeHaber: string; // "D" = debit, "H" = credit
}

export function isSaldoInicial(description: string): boolean {
  return /saldo\s+inicial/i.test(description);
}

export function normalizeSantanderUnbilledApiMovements(captures: unknown[]): BankMovement[] {
  const movements: BankMovement[] = [];
  for (const capture of captures) {
    const obj = capture as { DATA?: { MatrizMovimientos?: SantanderCcApiMovement[] } };
    const list = obj?.DATA?.MatrizMovimientos;
    if (!Array.isArray(list)) continue;
    for (const m of list) {
      const raw = parseChileanAmount(m.Importe);
      if (!raw || isNaN(raw)) continue;
      const isDebit = m.IndicadorDebeHaber === "D";
      const amount = isDebit ? -raw : raw;
      const description = (m.Comercio?.trim() || m.Descripcion?.trim() || "").trim();
      if (isSaldoInicial(description)) continue;
      movements.push({
        date: normalizeDate(m.Fecha),
        description,
        amount,
        balance: 0,
        source: MOVEMENT_SOURCE.credit_card_unbilled,
      });
    }
  }
  return movements;
}

interface SantanderBilledApiMovement {
  FechaTxs: string; // "2026-01-28"
  NombreComercio: string;
  MontoTxs: string; // "0000833685" or "50.000" (Chilean thousands, leading zeros)
  NumeroCuotas: string; // "00"
  TotalCuotas: string; // "00"
}

export function normalizeSantanderBilledApiMovements(captures: unknown[]): BankMovement[] {
  const movements: BankMovement[] = [];
  for (const capture of captures) {
    const path = (capture as Record<string, unknown>)?.DATA as Record<string, unknown> | undefined;
    const response = path?.AS_TIB_WM02_CONEstCtaNacional_Response as
      | Record<string, unknown>
      | undefined;
    const output = response?.OUTPUT as Record<string, unknown> | undefined;
    const list = output?.Matriz as SantanderBilledApiMovement[] | undefined;
    if (!Array.isArray(list)) continue;
    for (const m of list) {
      // Strip leading zeros + dots (Chilean thousands separator), parse as integer pesos
      const cleaned = m.MontoTxs.replace(/^0+/, "").replace(/\./g, "") || "0";
      const raw = parseInt(cleaned, 10);
      if (!raw || isNaN(raw)) continue;
      if (isSaldoInicial(m.NombreComercio)) continue;
      const isPayment = m.NombreComercio.toLowerCase().includes("monto cancelado");
      const amount = isPayment ? raw : -raw;
      const totalCuotas = parseInt(m.TotalCuotas.replace(/^0+/, "") || "0", 10);
      const currentCuota = parseInt(m.NumeroCuotas.replace(/^0+/, "") || "0", 10);
      const installments =
        totalCuotas > 0
          ? `${String(currentCuota).padStart(2, "0")}/${String(totalCuotas).padStart(2, "0")}`
          : undefined;
      movements.push({
        date: normalizeDate(m.FechaTxs),
        description: m.NombreComercio,
        amount,
        balance: 0,
        source: MOVEMENT_SOURCE.credit_card_billed,
        ...(installments ? { installments } : {}),
      });
    }
  }
  return movements;
}

interface SantanderProductEntry {
  PRODUCTO?: string;
  GLOSACORTA?: string; // "WORLDMEMBER VISA"
  NUMEROPAN?: string; // full PAN, only the last 4 digits are kept
  CUPO?: string; // "000000000100000000" (centavos)
  MONTODISPONIBLE?: string;
  MONTOUTILIZADO?: string;
  CODIGOMONEDA?: string; // "CLP" | "USD"
  AGRUPACIONCOMERCIAL?: string; // "TCR" = tarjeta de crédito
}

interface SantanderCardDevice {
  debitOrCreditCard?: string; // "C" = credit, "D" = debit
  cardNumber?: string;
  productComment?: string; // "WorldMember Visa LATAM Pass"
}

function centavosToUnits(raw?: string): number {
  const digits = (raw || "").replace(/[^0-9]/g, "");
  return digits ? Math.round(parseInt(digits, 10) / 100) : 0;
}

function lastFour(raw?: string): string | undefined {
  const digits = (raw || "").replace(/[^0-9]/g, "");
  return digits.length >= 4 ? digits.slice(-4) : undefined;
}

function titleCase(text: string): string {
  return text.toLowerCase().replace(/\b\p{L}/gu, (c) => c.toUpperCase());
}

/**
 * Builds one CreditCardBalance per card (grouped by the last 4 digits of the PAN) from the
 * product summary and card list responses. The label uses the commercial name when available
 * (e.g. "Visa Signature ****1234"); only the last 4 digits are exposed.
 */
export function buildSantanderCreditCards(
  productCaptures: unknown[],
  cardCaptures: unknown[],
): CreditCardBalance[] {
  const names = new Map<string, string>();
  for (const capture of cardCaptures) {
    const list = (capture as { output?: SantanderCardDevice[] })?.output;
    if (!Array.isArray(list)) continue;
    for (const c of list) {
      if (c.debitOrCreditCard && c.debitOrCreditCard !== "C") continue;
      const last4 = lastFour(c.cardNumber);
      const name = c.productComment?.trim();
      if (last4 && name && !names.has(last4)) names.set(last4, name);
    }
  }

  const cards = new Map<string, CreditCardBalance>();
  for (const capture of productCaptures) {
    const matrices = (capture as { DATA?: { OUTPUT?: { MATRICES?: Record<string, unknown> } } })
      ?.DATA?.OUTPUT?.MATRICES;
    if (!matrices || typeof matrices !== "object") continue;
    for (const matrix of Object.values(matrices)) {
      const entries = (matrix as { e1?: SantanderProductEntry[] })?.e1;
      if (!Array.isArray(entries)) continue;
      for (const e of entries) {
        if (e.AGRUPACIONCOMERCIAL !== "TCR") continue;
        const last4 = lastFour(e.NUMEROPAN);
        if (!last4) continue;
        let card = cards.get(last4);
        if (!card) {
          const name = names.get(last4) || titleCase(e.GLOSACORTA?.trim() || "Tarjeta de Crédito");
          card = { label: `${name} ****${last4}` };
          cards.set(last4, card);
        }
        const limits = {
          used: centavosToUnits(e.MONTOUTILIZADO),
          available: centavosToUnits(e.MONTODISPONIBLE),
          total: centavosToUnits(e.CUPO),
        };
        if (e.CODIGOMONEDA === "USD") {
          if (limits.total > 0) card.international = { ...limits, currency: "USD" };
        } else if (!card.national) {
          card.national = limits;
        }
      }
    }
  }

  // Cards seen only in the card list (product summary not captured)
  for (const [last4, name] of names) {
    if (!cards.has(last4)) cards.set(last4, { label: `${name} ****${last4}` });
  }

  return [...cards.values()];
}

// Sidebar menu IDs — generated by Santander's Angular framework, may change
const SIDEBAR = {
  cuentas: "#menu-uid-0410",
  movimientos: "#menu-uid-0413",
  tarjetas: "#menu-uid-0420",
  misTc: ["#menu-uid-0421", "#menu-uid-042182"],
  maxX: 300,
};

/** Legacy login: RUT and password in the same form, inside iframe#login-frame */
const LOGIN_SELECTORS = {
  rutSelectors: ["#rut"],
  passwordSelectors: ["#pass"],
  rutFormat: "clean" as const,
};

/**
 * Current login (mibanco.santander.cl/stc/login): full page, two steps.
 * Step 1: #user + "Continuar". Step 2: #password + "Ingresar".
 * Both buttons stay disabled until the field has a value.
 */
const TWO_STEP_LOGIN = {
  rutSelector: "#user",
  passwordSelector: "#password",
  continueText: "continuar",
  submitText: "ingresar",
};

const TWO_FACTOR_CONFIG = {
  timeoutEnvVar: "SANTANDER_2FA_TIMEOUT_SEC",
  frameFn: async (page: Page) => {
    const handle = await page.$("iframe#login-frame");
    return handle ? await handle.contentFrame() : null;
  },
};

// ─── Santander-specific helpers ──────────────────────────────────────

type MovementAccount = { index: number; label: string };

async function getLoginFrame(page: Page): Promise<Frame | null> {
  const handle = await page.$("iframe#login-frame");
  return handle ? await handle.contentFrame() : null;
}

type LoginForm =
  | { kind: "two-step" }
  | { kind: "legacy"; ctx: Page | Frame };

/** Waits until either the current two-step login page or the legacy iframe form is ready. */
async function waitForLoginForm(page: Page, timeoutMs = 20000): Promise<LoginForm | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await page.$(TWO_STEP_LOGIN.rutSelector).catch(() => null)) return { kind: "two-step" };

    const frame = await getLoginFrame(page).catch(() => null);
    const legacyCtx = frame || page;
    const legacyRut = await legacyCtx.$("#rut").catch(() => null);
    const legacyPass = await legacyCtx.$("#pass").catch(() => null);
    if (legacyRut && legacyPass) return { kind: "legacy", ctx: legacyCtx };

    await delay(500);
  }
  return null;
}

/** Clicks the first enabled button whose text matches, waiting for it to become enabled. */
async function clickEnabledButton(page: Page, text: string, timeoutMs = 10000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const clicked = await page.evaluate((target: string) => {
      const buttons = Array.from(document.querySelectorAll("button"));
      const btn = buttons.find((b) => (b as HTMLElement).innerText?.trim().toLowerCase() === target);
      if (!btn || (btn as HTMLButtonElement).disabled || btn.getAttribute("aria-disabled") === "true") return false;
      (btn as HTMLElement).click();
      return true;
    }, text).catch(() => false);
    if (clicked) return true;
    await delay(300);
  }
  return false;
}

async function typeInto(page: Page, selector: string, value: string): Promise<boolean> {
  const el = await page.$(selector);
  if (!el) return false;
  await el.click({ clickCount: 3 });
  await el.type(value, { delay: 50 });
  return true;
}

/** Returns true if any login form (current or legacy) is still on screen. */
async function isLoginFormVisible(page: Page): Promise<boolean> {
  try {
    const visible = await page.evaluate((sels: string[]) =>
      sels.some((sel) => {
        const el = document.querySelector(sel) as HTMLElement | null;
        return !!el && el.offsetParent !== null;
      }), [TWO_STEP_LOGIN.rutSelector, TWO_STEP_LOGIN.passwordSelector]);
    if (visible) return true;
  } catch { /* navigation in progress */ }
  // Use Puppeteer's frame API (not page.evaluate) to bypass cross-origin restrictions
  try {
    const frame = await getLoginFrame(page);
    if (frame && (await frame.$("#rut")) !== null) return true;
  } catch { /* frame detached — login likely succeeded */ }
  return false;
}

async function listMovementAccounts(page: Page): Promise<MovementAccount[]> {
  return await page.evaluate(() => {
    const slides = Array.from(document.querySelectorAll("#tabs-carousel-movs .swiper-slide"));
    const out: Array<{ index: number; label: string }> = [];
    for (let i = 0; i < slides.length; i++) {
      const slide = slides[i] as HTMLElement;
      const text = slide.innerText?.replace(/\s+/g, " ").trim() || "";
      if (!text) continue;
      const typeMatch = text.match(/Cuenta\s+(Corriente|Vista)/i);
      const numberMatch = text.match(/\d(?:[\s.]\d+){3,}/);
      const type = typeMatch ? `Cuenta ${typeMatch[1]}` : "Cuenta";
      const number = numberMatch ? numberMatch[0].replace(/\s+/g, " ").trim() : `#${i + 1}`;
      out.push({ index: i, label: `${type} ${number}`.trim() });
    }
    return out;
  });
}

async function selectMovementAccount(page: Page, index: number): Promise<boolean> {
  const clicked = await page.evaluate((targetIndex: number) => {
    const byAria = document.querySelector(
      `#tabs-carousel-movs [aria-label='Go to slide ${targetIndex + 1}']`,
    ) as HTMLElement | null;
    if (byAria) { byAria.click(); return true; }

    const dots = Array.from(document.querySelectorAll("#tabs-carousel-movs .swiper-pagination-bullet"));
    if (dots[targetIndex]) { (dots[targetIndex] as HTMLElement).click(); return true; }

    const slides = Array.from(document.querySelectorAll("#tabs-carousel-movs .swiper-slide"));
    if (slides[targetIndex]) {
      const slide = slides[targetIndex] as HTMLElement;
      const clickable =
        (slide.querySelector(".container-account, .container-account-ccc, .container-image") as HTMLElement | null) ||
        slide;
      clickable.click();
      return true;
    }
    return false;
  }, index);

  if (!clicked) return false;
  await delay(1200);

  // Verify the correct slide activated
  const verify = async () =>
    page.evaluate(() => {
      const slides = Array.from(document.querySelectorAll("#tabs-carousel-movs .swiper-slide"));
      return slides.findIndex((s) => (s as HTMLElement).className.includes("swiper-slide-active"));
    });

  if ((await verify()) === index) return true;
  await delay(1800);
  return (await verify()) === index;
}

async function navigateToMovements(page: Page, debugLog: string[]): Promise<void> {
  // Try sidebar: Cuentas → Movimientos
  const cuentasClicked = await clickSidebarItem(
    page, [SIDEBAR.cuentas], ["cuentas"], SIDEBAR.maxX,
  );
  if (cuentasClicked) {
    debugLog.push("  Sidebar: Cuentas");
    await delay(2000);
  }

  const movClicked = await clickSidebarItem(
    page, [SIDEBAR.movimientos], ["movimientos"], SIDEBAR.maxX,
  );
  if (movClicked) {
    debugLog.push("  Sidebar: Movimientos");
    await delay(4500);
    return;
  }

  // Fallback: click account widget on dashboard
  const widgetSel = await clickWidget(page, [
    "#cuentas .box-product",
    "#cuentas .mat-ripple.box-product",
    "#cuentas .datos",
    "#cuentas .product-container .mat-ripple",
  ], 4500);
  if (widgetSel) {
    debugLog.push(`  Account widget: ${widgetSel}`);
    return;
  }

  // Last resort: TC movements widget
  const tcWidget = await clickWidget(page, [
    "#tarjetas-creditos .movement",
    "#tarjetas-creditos .menu-popup .movement",
    "#tarjetas-creditos .container-hover .movement",
  ], 4500);
  if (tcWidget) {
    debugLog.push(`  TC widget: ${tcWidget}`);
  } else {
    debugLog.push("  No direct movement entry point found from dashboard.");
  }
}

async function navigateToCreditCardSection(page: Page, debugLog: string[]): Promise<boolean> {
  // Open Tarjetas submenu
  const tarjetasClicked = await clickSidebarItem(
    page, [SIDEBAR.tarjetas], ["tarjetas"], SIDEBAR.maxX,
  );
  if (tarjetasClicked) {
    debugLog.push("  Tarjetas menu opened");
    await delay(1500);
  }

  // Click "Mis Tarjetas de Crédito"
  const tcClicked = await clickSidebarItem(
    page, SIDEBAR.misTc, ["mis tarjetas de crédito", "mis tarjetas de credito"], SIDEBAR.maxX,
  );
  if (tcClicked) {
    debugLog.push("  Opened 'Mis Tarjetas de Credito'");
    await delay(3500);
  }

  if (page.url().toLowerCase().includes("saldos_tc")) return true;

  // Fallback: dashboard TC widget
  const widget = await clickWidget(page, [
    "#tarjetas-creditos .movement",
    "#tarjetas-creditos .container-hover .movement",
    "#tarjetas-creditos .menu-popup .movement",
  ]);
  if (widget) {
    debugLog.push("  Opened TC from dashboard widget");
  }

  return page.url().toLowerCase().includes("saldos_tc");
}

// ─── Main scrape function ────────────────────────────────────────────

async function scrapeSantander(
  session: BrowserSession,
  options: ScraperOptions,
): Promise<ScrapeResult> {
  const { rut, password, saveScreenshots: doScreenshots, onProgress } = options;
  const { page, debugLog, screenshot: doSave } = session;
  const bank = "santander";
  const progress = onProgress || (() => {});

  // Install API interceptor before first page.goto()
  const interceptor = await createInterceptor(page, [
    { id: "santander-checking", urlPrefix: SANTANDER_CHECKING_API_PREFIX },
    { id: "santander-credit-card-unbilled", urlPrefix: SANTANDER_CC_API_PREFIX },
    { id: "santander-credit-card-billed", urlPrefix: SANTANDER_CC_BILLED_API_PREFIX },
    { id: "santander-products", urlPrefix: SANTANDER_PRODUCTS_API_PREFIX },
    { id: "santander-cards", urlPrefix: SANTANDER_CARDS_API_PREFIX },
  ]);

  // 1. Navigate
  debugLog.push("1. Navigating to Santander...");
  progress("Abriendo sitio del banco...");
  await page.goto(BANK_URL, { waitUntil: "networkidle2", timeout: 30000 });
  await delay(2000);
  await dismissBanners(page);
  await doSave(page, "01-homepage");

  // 2. Open login
  debugLog.push("2. Opening login form...");
  const loginOpened =
    (await page.$eval("#btnIngresar", (el) => {
      (el as HTMLElement).click();
      return true;
    }).catch(() => false)) ||
    (await clickByText(page, [
      "ingresar", "acceso clientes", "banco en linea", "iniciar sesión", "iniciar sesion",
    ]));

  if (!loginOpened) {
    const ss = await page.screenshot({ encoding: "base64" });
    return { success: false, bank, accounts: [], error: "No se encontró el botón de ingreso.", screenshot: ss as string, debug: debugLog.join("\n") };
  }

  const loginForm = await waitForLoginForm(page);
  await doSave(page, "02-login");
  if (!loginForm) {
    const ss = await page.screenshot({ encoding: "base64" });
    return { success: false, bank, accounts: [], error: "No cargaron los campos de login (RUT/clave).", screenshot: ss as string, debug: debugLog.join("\n") };
  }

  const fail = async (error: string): Promise<ScrapeResult> => {
    const ss = await page.screenshot({ encoding: "base64" });
    return { success: false, bank, accounts: [], error, screenshot: ss as string, debug: debugLog.join("\n") };
  };

  if (loginForm.kind === "two-step") {
    debugLog.push("  Login en dos pasos detectado.");

    // 3. RUT + Continuar
    debugLog.push("3. Filling RUT...");
    progress("Ingresando RUT...");
    if (!(await typeInto(page, TWO_STEP_LOGIN.rutSelector, rut.replace(/[.\-\s]/g, "")))) {
      return fail("No se encontró campo de RUT.");
    }
    await delay(500);
    if (!(await clickEnabledButton(page, TWO_STEP_LOGIN.continueText))) {
      return fail("El botón Continuar no se habilitó tras ingresar el RUT.");
    }

    // 4. Clave Digital
    debugLog.push("4. Filling password...");
    try {
      await page.waitForSelector(TWO_STEP_LOGIN.passwordSelector, { visible: true, timeout: 15000 });
    } catch {
      const loginError = await detectLoginError(page);
      return fail(loginError ? `Error del banco: ${loginError}` : "No apareció el campo de Clave Digital tras ingresar el RUT.");
    }
    await doSave(page, "02b-password");
    if (!(await typeInto(page, TWO_STEP_LOGIN.passwordSelector, password))) {
      return fail("No se encontró campo de clave.");
    }
    await delay(500);

    // 5. Ingresar
    debugLog.push("5. Submitting login...");
    progress("Iniciando sesión...");
    if (!(await clickEnabledButton(page, TWO_STEP_LOGIN.submitText))) {
      return fail("El botón Ingresar no se habilitó tras ingresar la clave.");
    }
  } else {
    const ctx = loginForm.ctx;
    if (ctx !== page) debugLog.push("  Login iframe detectado.");

    // 3-5. Legacy login
    debugLog.push("3. Filling RUT...");
    progress("Ingresando RUT...");
    if (!(await fillRut(ctx, rut, LOGIN_SELECTORS))) return fail("No se encontró campo de RUT.");
    await delay(3500);

    debugLog.push("4. Filling password...");
    if (!(await fillPassword(ctx, password, LOGIN_SELECTORS))) return fail("No se encontró campo de clave.");
    await delay(700);

    debugLog.push("5. Submitting login...");
    progress("Iniciando sesión...");
    await clickSubmit(ctx, page, LOGIN_SELECTORS);
  }

  await delay(7000);
  await doSave(page, "03-post-login");

  // 2FA check
  if (await detect2FA(page, TWO_FACTOR_CONFIG)) {
    const approved = await waitFor2FA(page, debugLog, TWO_FACTOR_CONFIG);
    await doSave(page, "03b-after-2fa");
    if (!approved) {
      const ss = await page.screenshot({ encoding: "base64" });
      return { success: false, bank, accounts: [], error: "Timeout esperando aprobación de 2FA.", screenshot: ss as string, debug: debugLog.join("\n") };
    }
  }

  // Login error check
  const loginError = await detectLoginError(page, await getLoginFrame(page));
  if (loginError) {
    const ss = await page.screenshot({ encoding: "base64" });
    return { success: false, bank, accounts: [], error: `Error del banco: ${loginError}`, screenshot: ss as string, debug: debugLog.join("\n") };
  }

  if (await isLoginFormVisible(page)) {
    return fail("Login fallido: formulario de acceso sigue visible tras el intento.");
  }

  debugLog.push("6. Login OK.");
  progress("Sesión iniciada correctamente");
  await closePopups(page);

  // 7. Navigate to movements
  debugLog.push("7. Navigating to movements...");
  progress("Extrayendo movimientos de cuenta...");
  await navigateToMovements(page, debugLog);
  await delay(4000);
  await doSave(page, "04-movements");

  // Multi-account handling
  const accounts = await listMovementAccounts(page);
  if (accounts.length > 0) {
    debugLog.push(`  Accounts: ${accounts.map((a) => a.label).join(" | ")}`);
  }

  let movements: BankMovement[] = [];

  // Try API interception for checking account
  const checkingCaptures = await interceptor.waitFor("santander-checking", 10_000);
  if (checkingCaptures.length > 0) {
    debugLog.push(`  Checking API: ${checkingCaptures.length} response(s) captured`);
    const apiMovements = normalizeSantanderCheckingApiMovements(checkingCaptures);
    debugLog.push(`  Checking API movements: ${apiMovements.length}`);
    if (apiMovements.length > 0) {
      movements.push(...apiMovements);
    }
  }

  if (movements.length === 0) {
    debugLog.push("  Checking API: no data, falling back to HTML extraction");
    if (accounts.length <= 1) {
      movements = await paginateAndExtract(page, extractAccountMovements, debugLog);
    } else {
      for (const account of accounts) {
        const switched = await selectMovementAccount(page, account.index);
        if (!switched) {
          debugLog.push(`  Could not switch to ${account.label}`);
          continue;
        }
        const acctMovements = await paginateAndExtract(page, extractAccountMovements, debugLog);
        movements.push(...acctMovements);
        debugLog.push(`  ${account.label}: ${acctMovements.length} movement(s)`);
      }
    }
  }
  movements = deduplicateMovements(movements);

  // 7b. Credit card movements (kept apart from account movements, like the other banks)
  let cardMovements: BankMovement[] = [];
  debugLog.push("7b. Navigating to credit card movements...");
  progress("Extrayendo movimientos de tarjeta de crédito...");
  const tcReady = await navigateToCreditCardSection(page, debugLog);
  if (tcReady) {
    if (await clickTcTab(page, "movimientos por facturar")) {
      const unbilledCaptures = await interceptor.waitFor("santander-credit-card-unbilled", 10_000);
      if (unbilledCaptures.length > 0) {
        const unbilledMovements = normalizeSantanderUnbilledApiMovements(unbilledCaptures);
        cardMovements.push(...unbilledMovements);
        debugLog.push(`  CC API (unbilled): ${unbilledMovements.length} movement(s)`);
      } else {
        debugLog.push("  CC API (unbilled): no data, falling back to HTML extraction");
        const unbilled = await extractCreditCardMovements(page, "unbilled");
        cardMovements.push(...unbilled);
        debugLog.push(`  TC por facturar: ${unbilled.length} movement(s)`);
      }
    }
    if (await clickTcTab(page, "movimientos facturados")) {
      const billedCaptures = await interceptor.waitFor("santander-credit-card-billed", 10_000);
      if (billedCaptures.length > 0) {
        const billedMovements = normalizeSantanderBilledApiMovements(billedCaptures);
        cardMovements.push(...billedMovements);
        debugLog.push(`  CC API (billed): ${billedMovements.length} movement(s)`);
      } else {
        debugLog.push("  CC API (billed): no data, falling back to HTML extraction");
        const billed = await extractCreditCardMovements(page, "billed");
        cardMovements.push(...billed);
        debugLog.push(`  TC facturados: ${billed.length} movement(s)`);
      }
    }
  } else {
    debugLog.push("  Could not open credit card section.");
  }
  cardMovements = deduplicateMovements(cardMovements);

  // 8. Balance
  let balance: number | undefined;
  const withBalance = movements.find((m) => m.balance > 0);
  if (withBalance) {
    balance = withBalance.balance;
    debugLog.push(`  Balance from movements: $${balance.toLocaleString("es-CL")}`);
  }
  if (balance === undefined || balance === 0) {
    balance = await extractBalance(page);
  }

  // Card metadata (name, last 4 digits, limits). The movement APIs don't say which card a
  // movement belongs to, so with several cards all movements go to the first one.
  const cards = buildSantanderCreditCards(
    interceptor.getAll("santander-products"),
    interceptor.getAll("santander-cards"),
  );
  if (cards.length > 1) {
    debugLog.push(`  ${cards.length} credit cards found; movements assigned to ${cards[0].label}`);
  }
  if (cardMovements.length > 0) {
    if (cards.length === 0) cards.push({ label: "Tarjeta de Crédito Santander" });
    const mask = cards[0].label.match(/\*{4}\d{4}$/)?.[0];
    cards[0].movements = mask ? cardMovements.map((m) => ({ ...m, card: mask })) : cardMovements;
  }
  const creditCards: CreditCardBalance[] | undefined = cards.length > 0 ? cards : undefined;

  debugLog.push(`8. Extracted ${movements.length} account + ${cardMovements.length} credit card movement(s)`);
  progress(`Listo — ${movements.length + cardMovements.length} movimientos totales`);
  debugLog.push(balance !== undefined ? `9. Balance: $${balance.toLocaleString("es-CL")}` : "9. Balance not found");

  await doSave(page, "05-final");
  const ss = doScreenshots ? ((await page.screenshot({ encoding: "base64", fullPage: true })) as string) : undefined;

  return { success: true, bank, accounts: [{ balance, movements }], creditCards, screenshot: ss, debug: debugLog.join("\n") };
}

// ─── Export ──────────────────────────────────────────────────────────

const santander: BankScraper = {
  id: "santander",
  name: "Banco Santander",
  url: BANK_URL,
  scrape: (options) => runScraper("santander", options, {}, scrapeSantander),
};

export default santander;
