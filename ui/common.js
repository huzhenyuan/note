export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
export const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
// 本机系统验证：Windows 走 Windows Hello，macOS 走 Touch ID / Mac 密码。
export const IS_MAC = /Mac|iPhone|iPad/.test(navigator.userAgent);
export const AUTH_NAME = IS_MAC ? "Touch ID / Mac 密码" : "Windows Hello";
export const AUTH_SYSTEM = IS_MAC ? "Mac 系统验证" : "Windows 系统验证";
export const AUTH_HINT = IS_MAC ? "Touch ID 或 Mac 密码" : "Windows Hello";
export const names = { folder:"文件夹", doc:"文档", md:"Markdown", board:"画板", db:"数据库", image:"图片" };
export const parent = path => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
export const leaf = path => path.split("/").at(-1);
export const stem = path => leaf(path).replace(/\.note$/i,"").replace(/\.(md|xml|excalidraw|sqlite)$/i,"");
export const date = timestamp => timestamp ? new Intl.DateTimeFormat("zh-CN",{year:"numeric",month:"numeric",day:"numeric"}).format(timestamp) : "—";
export const bytes = value => {
  let number = Number(value) || 0, unit = 0;
  const units = ["B", "KB", "MB", "GB", "TB"];
  while (number >= 1024 && unit < units.length - 1) { number /= 1024; unit += 1; }
  return (unit ? number.toFixed(number < 10 ? 1 : 0) : String(Math.round(number))) + " " + units[unit];
};
export const uid = () => crypto.randomUUID();

const glyph = {
  folder:"M3 6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
  doc:"M6 3h8l4 4v14H6z M14 3v5h4 M9 12h6 M9 16h6",
  md:"M6 3h8l4 4v14H6z M14 3v5h4 M8 16v-4l2 2 2-2v4 M15 12v4m-1-1 1 1 1-1",
  board:"M3 6h18v12H3z M7 14l3-3 3 2 4-4 M12 18v3",
  db:"M4 5h16v14H4z M4 10h16 M4 14h16 M10 10v9",
  image:"M4 4h16v16H4z M4 16l5-4 4 4 3-3 4 4 M15 8h.01",
  lock:"M6 11h12v9H6z M9 11V8a3 3 0 1 1 6 0v3 M12 15v2",
  unlock:"M6 11h12v9H6z M9 11V7a3 3 0 0 1 6 0 M12 15v2",
  panel:"M3 5h18v14H3z M9 5v14",
  plus:"M12 5v14 M5 12h14",
  grid:"M4 4h6v6H4z M14 4h6v6h-6z M4 14h6v6H4z M14 14h6v6h-6z",
  search:"M16 10a6 6 0 1 1-12 0 6 6 0 0 1 12 0z M15 15l5 5",
  comment:"M20 4H4v13h4v4l5-4h7z M8 9h8 M8 12h5",
  more:"M5 12h.01 M12 12h.01 M19 12h.01",
  gear:"M12 3l2 2 3 .3.7 2.7 2.3 2v3l-2.3 2-.7 2.7-3 .3-2 2-2-2-3-.3-.7-2.7-2.3-2v-3l2.3-2L7 5.3l3-.3z M15 11.5a3 3 0 1 1-6 0 3 3 0 0 1 6 0z",
  chevron:"M9 6l6 6-6 6",
  down:"M6 9l6 6 6-6",
  close:"M6 6l12 12 M18 6L6 18",
  copy:"M8 8h12v12H8z M16 4H4v12",
  back:"M14 6l-6 6 6 6",
  check:"M5 12l4 4 10-10",
  pin:"M9 3h6 M10 3v6l-4 4v2h12v-2l-4-4V3 M12 15v6",
  clock:"M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z M12 7v5l3 2",
  trash:"M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1-13 M10 10v7 M14 10v7",
  external:"M13 4h7v7 M20 4l-9 9 M10 6H5v13h13v-5",
  filter:"M4 6h16l-6 7v5l-4 2v-7z",
  list:"M8 6h12 M8 12h12 M8 18h12 M4 6h.01 M4 12h.01 M4 18h.01",
  split:"M4 5h16v14H4z M12 5v14",
  undo:"M9 5l-5 5 5 5 M4 10h10a5 5 0 0 1 0 10",
  refresh:"M20 10a8 8 0 1 0 0 5 M20 4v6h-6",
  minus:"M5 12h14",
  code:"M9 8l-4 4 4 4 M15 8l4 4-4 4"
};

export function icon(name, size = 18) {
  return '<svg aria-hidden="true" width="'+ size +'" height="'+ size +'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="'+(name==="more" ? 3 : 1.65)+'" stroke-linecap="round" stroke-linejoin="round"><path d="'+(glyph[name] || glyph.doc)+'"/></svg>';
}
export function button(action, label, { value, cls="", title, disabled=false, expanded } = {}) {
  return '<button type="button" data-action="'+action+'"'+(value===undefined ? "" : ' data-value="'+esc(value)+'"')+' class="'+cls+'"'+(title ? ' title="'+esc(title)+'" aria-label="'+esc(title)+'"' : "")+(disabled ? " disabled" : "")+(expanded===undefined?"":' aria-expanded="'+expanded+'"')+'>'+label+'</button>';
}
export const iconButton = (action, name, title, value) => button(action,icon(name),{value,cls:"icon",title});
export function menuRow(action,label,value,key="",prefix="") {
  return button(action,(prefix ? icon(prefix,15) : "")+'<span>'+esc(label)+'</span>'+(key?'<kbd>'+esc(key)+'</kbd>':""),{value,cls:"menu-row"+(action==="ask-trash"?" danger":"")});
}
export const divider = '<hr class="menu-divider">';

