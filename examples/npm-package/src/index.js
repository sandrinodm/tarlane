/**
 * Builds a friendly greeting for registry smoke tests.
 *
 * @param {string} name Subject to greet.
 * @returns {string} Greeting message.
 */
export function greet(name = 'registry') {
  return `hello, ${name}`;
}
