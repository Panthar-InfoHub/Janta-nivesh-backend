import axios from "axios";
import logger from "../../middleware/logger.js";

const MFAPI_BASE_URL = "https://api.mfapi.in";
const AMFI_NAV_URLS = [
    "https://www.amfiindia.com/spages/NAVAll.txt",
    "https://portal.amfiindia.com/spages/NAVAll.txt",
];
const AMFI_SIF_NAV_URL = "https://portal.amfiindia.com/spages/SIF_NAVAll.txt";
const AMFI_HISTORY_URL = "https://portal.amfiindia.com/DownloadNAVHistoryReport_Po.aspx";
const AMFI_MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const AMFI_HEADERS = {
    "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Accept": "text/plain,text/html,application/xhtml+xml,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Cache-Control": "no-cache",
};
const REQUEST_TIMEOUT_MS = 15000;

const AMFI_MONTHS: Record<string, string> = {
    jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
    jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
};

export type AmfiNavPoint = {
    nav: number;
    nav_date: Date;
};

export type AmfiNavMap = {
    by_isin: Map<string, AmfiNavPoint>;
    by_scheme_code: Map<number, AmfiNavPoint>;
};

/** One row of mfapi's master list (GET /mf). */
export type MfApiMasterRow = {
    schemeCode: number;
    schemeName: string;
    isinGrowth: string | null;
    isinDivReinvestment: string | null;
};

/**
 * GET /mf/:scheme_code/latest - meta + a single-element data array.
 * GET /mf/:scheme_code        - same shape, but data[] carries the fund's whole NAV history.
 */
export type MfApiLatestResponse = {
    meta?: {
        fund_house?: string;
        scheme_type?: string;
        scheme_category?: string;
        scheme_code?: number;
        scheme_name?: string;
        isin_growth?: string | null;
        isin_div_reinvestment?: string | null;
    };
    data?: { date: string; nav: string }[];
    status?: string;
};

// Thin client for mfapi.in - our NAV source now that the Finnsys master feed is gone.
// No DB access here, same rule as services/cybrilla and services/fintech-primitive.
class MfApiServiceClass {

    /**
     * Full scheme master (~40k rows, several MB). Fetched once per sync run and turned into an
     * in-memory isin -> schemeCode map by the caller - mfapi has no lookup-by-isin endpoint.
     */
    get_master_list = async (): Promise<MfApiMasterRow[]> => {
        logger.debug("Fetching mfapi master scheme list");

        const response = await axios.get<MfApiMasterRow[]>(`${MFAPI_BASE_URL}/mf`, {
            timeout: 120000, // large payload, needs more room than the per-fund calls
        });

        const rows = Array.isArray(response.data) ? response.data : [];
        logger.info(`mfapi master list fetched: ${rows.length} schemes`);
        return rows;
    }

    /**
     * Full NAV history for one scheme - the same endpoint as get_latest_nav minus the /latest
     * segment, so data[] carries every point the fund has rather than one.
     *
     * The endpoint also accepts startDate/endDate (ISO) to narrow the range; we deliberately pass
     * neither. The metrics job only looks back 5 years, but taking everything avoids the silent
     * null-return case where a lookback window lands right at the edge of a truncated range.
     *
     * Returns null on any failure - a bad fund is reported, never aborts the batch.
     */
    get_full_history = async (scheme_code: number): Promise<MfApiLatestResponse | null> => {
        try {
            const response = await axios.get<MfApiLatestResponse>(
                `${MFAPI_BASE_URL}/mf/${scheme_code}`,
                { timeout: 60000 } // whole-history payloads are far larger than the /latest one
            );
            return response.data ?? null;
        } catch (error: any) {
            logger.error(`mfapi NAV history fetch failed for scheme_code ${scheme_code}`, error?.message ?? error);
            return null;
        }
    }

    private parse_amfi_date = (raw: string): Date | null => {
        const parts = raw.trim().split("-");
        if (parts.length !== 3) return null;
        const [day, monRaw, year] = parts;
        const month = AMFI_MONTHS[monRaw.toLowerCase()];
        if (!month || !/^\d{1,2}$/.test(day) || !/^\d{4}$/.test(year)) return null;
        const parsed = new Date(`${year}-${month}-${day.padStart(2, "0")}T00:00:00.000Z`);
        return isNaN(parsed.getTime()) ? null : parsed;
    }

    private format_amfi_query_date = (date: Date): string => {
        const day = String(date.getUTCDate()).padStart(2, "0");
        const mon = AMFI_MONTH_NAMES[date.getUTCMonth()];
        const year = date.getUTCFullYear();
        return `${day}-${mon}-${year}`;
    }

    private parse_amfi_feed = (
        text: string,
        by_isin: Map<string, AmfiNavPoint>,
        by_scheme_code: Map<number, AmfiNavPoint>
    ): number => {
        let parsed_count = 0;

        for (const line of text.split(/\r?\n/)) {
            if (!line.includes(";")) continue;
            const cols = line.split(";");
            if (cols.length < 6) continue;

            const raw_code = cols[0].trim();
            if (!raw_code || raw_code.toLowerCase().startsWith("scheme")) continue;

            const nav = parseFloat(cols[cols.length - 2].trim());
            const nav_date = this.parse_amfi_date(cols[cols.length - 1]);
            if (isNaN(nav) || nav <= 0 || !nav_date) continue;

            const point: AmfiNavPoint = { nav, nav_date };
            // SIF feeds can use non-numeric scheme codes (e.g. "SIF-..."), so only index
            // numeric codes in by_scheme_code while always indexing ISINs in by_isin.
            if (/^\d+$/.test(raw_code)) {
                by_scheme_code.set(parseInt(raw_code, 10), point);
            }

            const isin1 = cols[1].trim().toUpperCase();
            const isin2 = cols[2].trim().toUpperCase();
            if (isin1 && isin1 !== "-") by_isin.set(isin1, point);
            if (isin2 && isin2 !== "-") by_isin.set(isin2, point);
            parsed_count++;
        }

        return parsed_count;
    }

    /**
     * Fetches AMFI's daily bulk NAV feeds (NAVAll.txt + SIF_NAVAll.txt) and indexes every
     * valid scheme by both ISIN (growth + IDCW reinvestment) and numeric AMFI scheme_code.
     * Returns null only if both feeds fail so callers can fall back to mfapi.in.
     */
    get_amfi_nav_map = async (): Promise<AmfiNavMap | null> => {
        const by_isin = new Map<string, AmfiNavPoint>();
        const by_scheme_code = new Map<number, AmfiNavPoint>();
        let loaded_any = false;
        let lastError: any = null;

        for (const url of AMFI_NAV_URLS) {
            try {
                logger.info("Fetching AMFI NAVAll.txt bulk feed", { url });
                const response = await axios.get<string>(url, {
                    timeout: 30000,
                    responseType: "text",
                    headers: AMFI_HEADERS,
                });

                const text = typeof response.data === "string" ? response.data : "";
                const count = this.parse_amfi_feed(text, by_isin, by_scheme_code);
                if (count > 0) {
                    loaded_any = true;
                    logger.info(`AMFI NAVAll.txt parsed: ${count} rows (${by_isin.size} ISINs)`, { url });
                    break;
                }
            } catch (error: any) {
                lastError = error;
                logger.warn("AMFI NAVAll.txt attempt failed", {
                    url,
                    status: error?.response?.status,
                    message: error?.message,
                });
            }
        }

        // Also merge SIF (Specialised Investment Fund) daily NAVs from AMFI's dedicated feed
        try {
            logger.info("Fetching AMFI SIF_NAVAll.txt bulk feed", { url: AMFI_SIF_NAV_URL });
            const sifResponse = await axios.get<string>(AMFI_SIF_NAV_URL, {
                timeout: 30000,
                responseType: "text",
                headers: AMFI_HEADERS,
            });
            const sifText = typeof sifResponse.data === "string" ? sifResponse.data : "";
            const sifCount = this.parse_amfi_feed(sifText, by_isin, by_scheme_code);
            if (sifCount > 0) {
                loaded_any = true;
                logger.info(`AMFI SIF_NAVAll.txt parsed: ${sifCount} rows (total ISINs: ${by_isin.size})`);
            }
        } catch (error: any) {
            lastError = lastError ?? error;
            logger.warn("AMFI SIF_NAVAll.txt fetch failed (continuing without SIF feed)", {
                status: error?.response?.status,
                message: error?.message,
            });
        }

        if (!loaded_any) {
            logger.error("AMFI NAVAll.txt fetch failed, falling back to mfapi.in", lastError?.message ?? lastError);
            return null;
        }

        return { by_isin, by_scheme_code };
    }

    /**
     * Fetches historical NAV points from AMFI's DownloadNAVHistoryReport_Po.aspx for a set of
     * ISINs (used for SIF funds or any scheme missing from mfapi.in). Walks backwards in 90-day
     * chunks up to `lookback_years`, stopping early once an older chunk yields no matches after
     * data was already seen.
     */
    get_amfi_history_by_isins = async (
        target_isins: Set<string>,
        lookback_years = 5
    ): Promise<Map<string, AmfiNavPoint[]>> => {
        const result = new Map<string, AmfiNavPoint[]>();
        if (target_isins.size === 0) return result;

        const CHUNK_DAYS = 90;
        const max_chunks = Math.ceil((lookback_years * 365) / CHUNK_DAYS);
        const end = new Date();
        let saw_any_match = false;
        let consecutive_empty = 0;

        for (let i = 0; i < max_chunks; i++) {
            const chunk_end = new Date(end.getTime() - i * CHUNK_DAYS * 86400_000);
            const chunk_start = new Date(chunk_end.getTime() - (CHUNK_DAYS - 1) * 86400_000);
            const frmdt = this.format_amfi_query_date(chunk_start);
            const todt = this.format_amfi_query_date(chunk_end);

            try {
                const response = await axios.get<string>(AMFI_HISTORY_URL, {
                    params: { tp: 1, frmdt, todt },
                    timeout: 45000,
                    responseType: "text",
                    headers: AMFI_HEADERS,
                });

                const text = typeof response.data === "string" ? response.data : "";
                let chunk_matches = 0;

                for (const line of text.split(/\r?\n/)) {
                    if (!line.includes(";")) continue;
                    const cols = line.split(";");
                    if (cols.length < 6) continue;
                    if (cols[0].trim().toLowerCase().startsWith("scheme")) continue;

                    // DownloadNAVHistoryReport_Po.aspx has 8 cols:
                    // Code;Name;ISIN1;ISIN2;NAV;Repurchase;Sale;Date
                    // Standard NAVAll format has 6 cols:
                    // Code;ISIN1;ISIN2;Name;NAV;Date
                    const is_8col = cols.length >= 8;
                    const isin1 = (is_8col ? cols[2] : cols[1]).trim().toUpperCase();
                    const isin2 = (is_8col ? cols[3] : cols[2]).trim().toUpperCase();
                    const matched_isin = target_isins.has(isin1)
                        ? isin1
                        : target_isins.has(isin2)
                            ? isin2
                            : null;
                    if (!matched_isin) continue;

                    const nav = parseFloat(cols[4].trim());
                    const nav_date = this.parse_amfi_date(cols[cols.length - 1]);
                    if (isNaN(nav) || nav <= 0 || !nav_date) continue;

                    let arr = result.get(matched_isin);
                    if (!arr) {
                        arr = [];
                        result.set(matched_isin, arr);
                    }
                    arr.push({ nav, nav_date });
                    chunk_matches++;
                }

                if (chunk_matches > 0) {
                    saw_any_match = true;
                    consecutive_empty = 0;
                } else {
                    consecutive_empty++;
                    if (saw_any_match || consecutive_empty >= 2) {
                        break;
                    }
                }
            } catch (error: any) {
                logger.warn("AMFI history chunk fetch failed", {
                    frmdt,
                    todt,
                    status: error?.response?.status,
                    message: error?.message,
                });
                break;
            }
        }

        return result;
    }

    /** Latest NAV point for one scheme (with backoff retry on 429/5xx). Returns null on failure. */
    get_latest_nav = async (scheme_code: number, max_retries = 2): Promise<MfApiLatestResponse | null> => {
        for (let attempt = 0; attempt <= max_retries; attempt++) {
            try {
                const response = await axios.get<MfApiLatestResponse>(
                    `${MFAPI_BASE_URL}/mf/${scheme_code}/latest`,
                    { timeout: REQUEST_TIMEOUT_MS }
                );
                return response.data ?? null;
            } catch (error: any) {
                const status = error?.response?.status;
                const retryable = status === 429 || (status >= 500 && status < 600);
                if (retryable && attempt < max_retries) {
                    const delay_ms = 1000 * Math.pow(2, attempt);
                    await new Promise((r) => setTimeout(r, delay_ms));
                    continue;
                }
                logger.error(`mfapi latest NAV fetch failed for scheme_code ${scheme_code}`, error?.message ?? error);
                return null;
            }
        }
        return null;
    }
}

export const mfapi_service = new MfApiServiceClass();
