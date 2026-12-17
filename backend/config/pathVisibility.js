/**
 * Learning-path visibility allowlist (first release).
 *
 * Only the slugs listed here are shown to users in the /learn path picker and
 * can be started for AI teaching. Every other published path is hidden — its
 * data is preserved in the database, it is simply not exposed.
 *
 * To change which paths are visible, edit this array. This is the single
 * source of truth used by:
 *   - GET  /api/learning/paths            (path picker list)
 *   - GET  /api/learning/paths/:pathId    (path detail)
 *   - teaching session start              (getOrCreateSession)
 */
const VISIBLE_PATH_SLUGS = [
  "fullstack-developer",       // Full-Stack MERN development
  "html-css",                  // HTML + CSS
  "html-css-javascript",       // HTML + CSS + JavaScript
  "html-css-javascript-react", // React.js
  "frontend-developer",        // Frontend
  "backend-developer",         // Backend
];

const VISIBLE_PATH_SET = new Set(VISIBLE_PATH_SLUGS);

function isPathVisible(slug) {
  return VISIBLE_PATH_SET.has(slug);
}

module.exports = { VISIBLE_PATH_SLUGS, VISIBLE_PATH_SET, isPathVisible };
