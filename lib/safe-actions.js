/**
 * Wrap server actions for use in client components. When the network drops or
 * the server fails, the promise rejects and a `busy` flag set before the call
 * would stay on forever; these versions return a normal { success: false }.
 */
export function safeActions(actions) {
  return Object.fromEntries(
    Object.entries(actions).map(([name, action]) => [
      name,
      async (...args) => {
        try {
          return await action(...args);
        } catch (error) {
          console.error(`${name} failed:`, error);
          return { success: false, error: "Could not reach the server. Please try again." };
        }
      },
    ]),
  );
}
