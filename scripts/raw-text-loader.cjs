// Turbopack loader: exposes a file's contents as a default-exported string,
// matching Vite's `?raw` imports (used by the Workers build).
module.exports = function rawTextLoader(source) {
  return `export default ${JSON.stringify(String(source))};`;
};
