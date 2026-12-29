/**
 * Tests only. Since 7.6 the MongoDB driver loads Node's `os` with a dynamic import(), which Jest's sandbox refuses without
 * --experimental-vm-modules; no client could then connect. This turns that one import into require(). The relay itself runs
 * the driver unchanged.
 */
const from = "await import('os')";
module.exports = {
  process(source, path) {
    if (!source.includes(from)) throw new Error(`${path} no longer contains ${from}: remove this transform from jest.config.js`);
    return { code: source.replace(from, "require('os')") };
  },
};
