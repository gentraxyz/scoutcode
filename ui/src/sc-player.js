// SoundCloud's widget api.js and player, running inside the sandboxed iframe soundcloud.ts creates: off the app's
// window, so the script can't reach it. The app talks to this over postMessage ({t:'sc', ...}).
(function () {
  var widget = null;

  function send(m) {
    window.parent.postMessage(m, '*');
  }

  function reply(id, ok, v) {
    send({ t: 'sc', id: id, ok: ok, v: v === undefined ? null : v });
  }

  function callWidget(m, a, id) {
    var w = widget;
    if (!w) return reply(id, false, 'no player');
    try {
      if (m === 'load') {
        var opts = a[1] || {};
        opts.callback = function () {
          reply(id, true);
        };
        w.load(a[0], opts);
      } else if (m === 'getDuration' || m === 'getCurrentSound' || m === 'getCurrentSoundIndex' || m === 'getSounds' || m === 'isPaused') {
        w[m](function (v) {
          reply(id, true, v);
        });
      } else if (m === 'play' || m === 'pause' || m === 'toggle' || m === 'next' || m === 'prev') {
        w[m]();
        reply(id, true);
      } else if (m === 'seekTo' || m === 'setVolume') {
        w[m](a[0]);
        reply(id, true);
      } else {
        reply(id, false, 'unknown ' + m);
      }
    } catch (e) {
      reply(id, false, String(e));
    }
  }

  function create(src) {
    var f = document.createElement('iframe');
    f.src = src;
    f.setAttribute('allow', 'autoplay; encrypted-media');
    document.body.appendChild(f);
    var w = window.SC.Widget(f);
    var E = window.SC.Widget.Events;
    w.bind(E.READY, function () {
      send({ t: 'sc', ev: 'ready' });
    });
    w.bind(E.PLAY, function () {
      send({ t: 'sc', ev: 'play' });
      w.getCurrentSound(function (s) {
        send({ t: 'sc', ev: 'sound', d: s || null });
      });
    });
    w.bind(E.PAUSE, function () {
      send({ t: 'sc', ev: 'pause' });
    });
    w.bind(E.FINISH, function () {
      send({ t: 'sc', ev: 'finish' });
    });
    w.bind(E.PLAY_PROGRESS, function (e) {
      send({ t: 'sc', ev: 'progress', d: (e && e.currentPosition) || 0 });
    });
    w.bind(E.ERROR, function () {
      send({ t: 'sc', ev: 'error' });
    });
    widget = w;
  }

  window.addEventListener('message', function (e) {
    if (e.source !== window.parent) return;
    var d = e.data;
    if (!d || d.t !== 'sc') return;
    if (d.m === 'create') {
      create(d.src);
      return;
    }
    callWidget(d.m, d.a || [], d.id);
  });

  var s = document.createElement('script');
  s.src = 'https://w.soundcloud.com/player/api.js';
  document.head.appendChild(s);
})();
