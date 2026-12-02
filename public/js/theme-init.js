(function () {
  try {
    localStorage.removeItem("wardgate_theme");
    var saved = localStorage.getItem("wardgate_theme_v2");
    if (!saved) {
      var m = document.cookie.match(/(?:^|;\s*)wardgate_theme_v2=(system|light|dark)(?:;|$)/);
      saved = m ? m[1] : null;
    }
    if (saved === "light" || saved === "dark") {
      document.documentElement.setAttribute("data-theme", saved);
    } else {
      document.documentElement.removeAttribute("data-theme");
    }
  } catch {
    // Ignore storage access restrictions
  }
})();
