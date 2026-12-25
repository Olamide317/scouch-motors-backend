import {
  verifyAndSettleTestPayment,
  PaymentVerificationError,
  PaymentSettlementError,
} from "./paymentSettlementService.js";

export { PaymentVerificationError, PaymentSettlementError };

/**
 * Compatibility wrapper forwarding verification through the shared
 * transactional settlement service.
 */
export async function verifyAndRecordTestPayment(reference, options = {}) {
  return verifyAndSettleTestPayment({
    reference,
    ...options,
  });
}