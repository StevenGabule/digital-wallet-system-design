/** `@app/rails/sim` — composition roots only (13 audits imports). */
export { SimulatedBankRail, type BankOutcome } from './bank.ts';
export { SimulatedCardRail, type CardScript } from './card.ts';
export { pumpOnce } from './pump.ts';
export { makeTestRailClock } from '../clock.ts';
