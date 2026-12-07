import { syncStripeRevenue } from "../src/server/revenue-stripe";
import { db } from "../src/server/db";
syncStripeRevenue()
  .then((result) => console.log(JSON.stringify(result)))
  .catch(() => {
    console.error(
      "Revenue sync failed. Review the sync status in Billing records.",
    );
    process.exitCode = 1;
  })
  .finally(() => db.end());
