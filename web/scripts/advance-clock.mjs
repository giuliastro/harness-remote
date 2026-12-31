/**
 * Move the page's clock forward by `ms` without waiting that long. Needs `page.clock.install()`
 * before the page loads.
 *
 * Only the page's timers are faked; its requests to the fake daemon still take real time. So the
 * clock moves one second at a time, with a short real pause for the reads those timers started.
 */
export async function advanceClock(page, ms) {
  for (let left = ms; left > 0; left -= 1_000) {
    await page.clock.runFor(Math.min(left, 1_000))
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}
