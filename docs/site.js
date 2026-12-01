// 다운로드 버튼을 최신 릴리즈의 파일로 바로 잇는다.
// 실패하면(오프라인, API 한도) 버튼은 원래대로 릴리즈 페이지로 간다.
(function () {
  var API = 'https://api.github.com/repos/wooyerine/pikgodong/releases/latest';
  fetch(API, { headers: { Accept: 'application/vnd.github+json' } })
    .then(function (res) { return res.ok ? res.json() : null; })
    .then(function (rel) {
      if (!rel || !Array.isArray(rel.assets)) return;
      var find = function (re) {
        var a = rel.assets.filter(function (x) { return re.test(x.name); })[0];
        return a ? a.browser_download_url : null;
      };
      var mac = find(/\.dmg$/);
      var win = find(/\.exe$/);
      var set = function (ids, url) {
        if (!url) return;
        ids.forEach(function (id) {
          var el = document.getElementById(id);
          if (el) el.href = url;
        });
      };
      set(['dl-mac', 'dl-mac2'], mac);
      set(['dl-win', 'dl-win2'], win);
      var ver = document.getElementById('dl-ver');
      if (ver && rel.tag_name) ver.textContent = rel.tag_name + ' · 무료 · 오픈소스 · 계정 없이 바로 써요';
    })
    .catch(function () { /* 버튼은 릴리즈 페이지로 간다 */ });

  var copy = document.getElementById('brew-copy');
  if (copy) {
    copy.addEventListener('click', function () {
      var text = document.getElementById('brew-cmd').textContent;
      var done = function () {
        copy.textContent = '복사됨';
        setTimeout(function () { copy.textContent = '복사'; }, 1500);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, function () {});
      }
    });
  }
})();
