/**
 * @file src/routes/(site)/checkout/+page.server.ts
 * @description Trader identity for the checkout form plus the initial cart
 * quote. Country/payment changes still refresh the quote from the client via
 * `POST /api/commerce/quote`; the server quote only removes the first-paint
 * round trip and uses server-known cart state (cookie, customer, tenant).
 */

import type { RequestEvent } from "@sveltejs/kit";
import { getDb } from "@src/databases/db";
import { isSecureCookieContext } from "@src/databases/auth/constants";
import { LocalCMS } from "@src/services/sdk";
import { requireCommerceTenantId } from "@src/plugins/commerce/tenant";
import { createCommerceStore } from "@src/plugins/commerce/store";
import { ensureCartSessionId } from "@src/plugins/commerce/cart-session";
import { getOrCreateCart } from "@src/plugins/commerce/cart-service";
import { breakdownToMajors, cartIsDigitalOnly, quoteCart } from "@src/plugins/commerce/quotes";
import { isCommercePro } from "@src/plugins/commerce/pro";
import { commerceLegalFor } from "@src/plugins/commerce/storefront.server";
import { consumerCopy } from "@src/plugins/commerce/consumer-copy";
import type { CommerceLegal } from "@src/plugins/commerce/legal";
import { getErrorMessage, rethrow } from "@utils/error-handling";
import { ensureCsrfToken } from "@utils/security/csrf-utils";
import { logger } from "@utils/logger";
import type { PageServerLoad } from "./$types";

/**
 * Quote the guest/customer cart for the checkout's initial country. A failure
 * leaves the form usable (the client refresh path is unchanged), so it never
 * escalates into the trader-identity fallback.
 */
async function initialQuote(
  { locals, cookies, url }: Pick<RequestEvent, "locals" | "cookies" | "url">,
  legal: CommerceLegal,
) {
  try {
    const tenantId = requireCommerceTenantId(locals.tenantId as string | null);
    const adapter = locals.dbAdapter || getDb();
    if (!adapter) return null;

    const store = createCommerceStore(new LocalCMS(adapter), tenantId);
    const allowGiftCards = await isCommercePro();
    const user = locals.user as { _id?: string; isAnonymous?: boolean } | null;
    const customerId = user && !user.isAnonymous && user._id ? String(user._id) : null;
    const sessionId = ensureCartSessionId(cookies, url);
    const cart = await getOrCreateCart(store, {
      sessionId,
      customerId,
      currency: legal.currency,
    });
    const country = legal.homeCountry || "DE";
    const skipShipping = cartIsDigitalOnly(cart);
    const breakdown = await quoteCart(
      store,
      cart,
      { country },
      { allowGiftCards, pricesIncludeTax: legal.pricesIncludeTax },
    );
    return { totals: breakdownToMajors(breakdown), skipShipping };
  } catch (err) {
    logger.debug("[Commerce] Initial checkout quote failed", { message: getErrorMessage(err) });
    return null;
  }
}

export const load: PageServerLoad = async (event) => {
  const { locals } = event;
  try {
    const state = await commerceLegalFor(locals.tenantId as string | null);
    const copy = consumerCopy(state.legal);
    // The removed client quote call used to establish the double-submit cookie on mount.
    if (state.enabled) {
      ensureCsrfToken(event.cookies, isSecureCookieContext(event.url.protocol, event.url.hostname));
    }
    const quote = state.enabled ? await initialQuote(event, state.legal) : null;
    return {
      enabled: state.enabled,
      identityReady: state.identityReady,
      legal: state.legal,
      quote,
      labels: {
        impressum: copy.impressum,
        privacy: copy.privacy,
        terms: copy.terms,
        withdraw: copy.withdraw,
        pay: copy.pay,
        vatIncluded: copy.vatIncluded,
        termsLabel: copy.termsLabel,
        withdrawalLabel: copy.withdrawalLabel,
        digitalLabel: copy.digitalLabel,
      },
    };
  } catch (err) {
    rethrow(err);
    logger.debug("[Commerce] Checkout legal load failed", {
      message: err instanceof Error ? err.message : String(err),
    });
    return { enabled: false, identityReady: false, legal: null, quote: null, labels: null };
  }
};
