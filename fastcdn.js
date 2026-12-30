/**
 * FastCDN — standalone online-source plugin for Lampa.
 *
 * Registers its own online component (like online_mod), so the movie card gets a
 * "Fast CDN" button that opens a full source view with filters:
 *   CDN (sort) -> Voice -> Quality, plus Season for serials.
 *
 * Sources:
 *   - CDNVideoHub  (playlist -> video/<vkId> -> VK CDN)
 *   - Filmix       (search -> post/<id>; via /filmix/ nginx proxy that sets the
 *                   app User-Agent Filmix requires; PRO+ token supported)
 *
 * Sources that return nothing are hidden; the CDN picker lists only sources
 * that actually have video, ranked by response speed (fastest first).
 *
 * 0.8.24 changes:
 *   - Filmix: decode HTML entities in norm(), score search candidates by both
 *     localized title and original_title (with a fallback search by
 *     original_title when the localized query yields no match) to disambiguate
 *     homonyms such as "Под прикрытием".
 *   - Surface an explicit diagnostic message when CDNVideoHub is empty and
 *     Filmix found the post but every link is rightsholder-blocked (abuse_),
 *     distinguishing missing/expired PRO+ from active PRO+.
 *   - Include ids.original in source cache keys to prevent homonym collisions.
 *
 * 0.8.23 changes:
 *   - Removed the server-side HLS relay integration; streams play directly
 *     in the browser or via the MPV bridge.
 *   - Direct MPV handoff (local bridge first, mpv:// fallback) and watch
 *     history via the fastcdn:mpv event are preserved.
 *
 * 0.8.22 changes:
 *   - idsOf(): stop treating Lampa's 'cub' source as Kinopoisk (cub uses TMDB
 *     IDs, which broke CDNVideoHub IMDb fallback or returned wrong titles).
 *   - FastCDN -> MPV handoff records Lampa watch history and surfaces
 *     mpv-bridge errors (e.g. HTTP 403 origin rejection) instead of failing silently.
 *   - UI polish: per-track quality label, honest CDNVideoHub 'Auto' label,
 *     highest-quality Filmix voice deduplication, XSS-safe empty() text,
 *     duplicate card-button guard.
 *
 * Earlier changes: progressive source rendering, bounded source lookup cache,
 * redacted stream URL logs, regression test suite, Filmix device id caching,
 * quality template expansion, self-update, IMDb fallback.
 *
 * @version 0.8.24
 */
(function () {
    'use strict';

    var VERSION = '0.8.24';
    var LOG = '[FastCDN] ';

    function log() {
        var a = Array.prototype.slice.call(arguments);
        a.unshift(LOG);
        console.log.apply(console, a);
    }

    function decodeEntities(s) {
        return (s || '').toString()
            .replace(/&#(\d+);/g, function (_, d) { return String.fromCharCode(parseInt(d, 10)); })
            .replace(/&#x([0-9a-f]+);/gi, function (_, h) { return String.fromCharCode(parseInt(h, 16)); })
            .replace(/&(amp|quot|apos|lt|gt);/gi, ' ');
    }

    function norm(s) {
        return decodeEntities(s).toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/gi, ' ').trim();
    }

    function randomHex(n) {
        var s = '', h = '0123456789abcdef';
        for (var i = 0; i < n; i++) s += h[Math.floor(Math.random() * 16)];
        return s;
    }

    function qualityOf(url) {
        if (!url) return 0;
        var m = url.match(/\[[,\d]*?(\d{3,4})[,\d]*?\]/) || url.match(/(\d{3,4})p/) || url.match(/\/(\d{3,4})\b/);
        return m ? parseInt(m[1]) : 0;
    }

    // Playerjs-style CDN links carry a quality template, e.g.
    //   .../1080p_[,,1080,720,480,].mp4   or   .../s01e06_%s.mp4
    // They are not real files until the placeholder is replaced by a quality.
    function linkQualities(url) {
        if (!url) return [];
        var out = [], m = url.match(/\[([,\d]*)\]/);
        if (m) m[1].split(',').forEach(function (x) { var n = parseInt(x); if (n >= 300 && n <= 4320) out.push(n); });
        if (!out.length) { var q = qualityOf(url); if (q) out.push(q); }
        out.sort(function (a, b) { return b - a; });
        return out;
    }

    function selectTrackQuality(track, qualities, index) {
        var requested = qualities[index];
        var supported = track.qualities || [];
        return supported.indexOf(requested) !== -1 ? requested : (supported[0] || 'Auto');
    }

    function hasQualityPlaceholder(url) {
        return /%s|%d(?![0-9a-f])/i.test(url || '');
    }

    function expandLink(url, quality) {
        if (!url) return url;
        var pick = parseInt(quality) || 0;
        var b = url.match(/\[([,\d]*)\]/);
        if (b) {
            var list = b[1].split(',').map(function (x) { return parseInt(x); })
                .filter(function (n) { return n >= 300 && n <= 4320; });
            if (list.length) {
                var chosen = (pick && list.indexOf(pick) !== -1) ? pick : Math.max.apply(null, list);
                return url.replace(/\[[,\d]*\]/, String(chosen));
            }
        }
        if (hasQualityPlaceholder(url) && pick) return url.replace(/%s|%d(?![0-9a-f])/gi, String(pick));
        return url;
    }

    function getJSON(url, ok, err) {
        var net = new Lampa.Reguest();
        net.timeout(15000);
        net.native(url, function (json) { ok(json); }, function (a, c) {
            log('request failed', url, a && a.status);
            if (err) err(a, c);
        }, false, { dataType: 'json' });
    }

    function recordHistory(card) {
        try {
            if (card && card.id && window.Lampa && Lampa.Favorite && Lampa.Favorite.add) {
                Lampa.Favorite.add('history', card, 100);
            }
            if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
                window.dispatchEvent(new CustomEvent('fastcdn:mpv', { detail: { card: card || null } }));
            }
        } catch (e) {}
    }

    // Hand a stream URL to the desktop bridge. Prefer the local endpoint:
    // Chromium will not launch the mpv:// scheme without user activation and
    // rewrites it into http://mpv//… (ERR_NAME_NOT_RESOLVED); http://127.0.0.1 is
    // exempt from mixed-content. The scheme stays as the fallback for non-HTTP errors.
    function toMpvUrl(abs, title, card) {
        recordHistory(card);
        var tell = function (why) {
            if (window.Lampa && Lampa.Noty) Lampa.Noty.show('FastCDN (MPV): ' + why);
        };
        var scheme = function () {
            var sep = abs.indexOf('?') === -1 ? '?' : '&';
            var payload = abs + sep + 'title=' + (title || '');
            var a = document.createElement('a');
            a.href = 'mpv://' + encodeURIComponent(payload);
            a.target = '_top';
            document.body.appendChild(a);
            a.click();
            a.remove();
        };
        var bridge = 'http://127.0.0.1:' + (window.FASTCDN_BRIDGE_PORT || 12777) +
            '/play?url=' + encodeURIComponent(abs) + '&title=' + encodeURIComponent(title || '');
        fetch(bridge, { cache: 'no-store' })
            .then(function (r) {
                if (r.ok) return;
                var err = new Error('HTTP ' + r.status);
                err.httpStatus = r.status;
                throw err;
            })
            .catch(function (err) {
                if (err && err.httpStatus === 403) {
                    tell('бридж отклонил Origin (обновите mpv-bridge)');
                    return;
                }
                if (err && err.httpStatus) {
                    tell('ошибка локального бриджа (' + err.httpStatus + ')');
                    return;
                }
                tell('локальный бридж недоступен — пробую mpv://');
                scheme();
            });
    }

    /* ================================================================== *
     * Sources. Each fetch(ids, ok, err) returns { isSerial, tracks: [...] }
     * track = { voice, season, episode, title, qualities:[..], url?, resolve?(q,cb,err) }
     * ================================================================== */

    var CDNVideoHub = {
        id: 'cdnvideohub',
        title: 'CDNVideoHub',
        base: 'https://plapi.cdnvideohub.com/api/v1/player/sv/',

        fetch: function (ids, ok, err) {
            var self = this;
            // The API accepts aggr=kp (Kinopoisk) as well as aggr=imdb. Preferring
            // Kinopoisk but falling back to IMDb makes the source work on any
            // Lampa content source: movie.id is a TMDB id when the balancer is
            // TMDB, and querying it as kp returns nothing (a TMDB id is not a
            // Kinopoisk id). IMDb is available on the movie object regardless.
            var aggr = ids.kp ? 'kp' : (ids.imdb ? 'imdb' : '');
            var id = ids.kp || ids.imdb;
            if (!aggr) { err('no kp/imdb'); return; }
            getJSON(self.base + 'playlist?pub=12&aggr=' + aggr + '&id=' + encodeURIComponent(id), function (json) {
                if (!json || !json.items || !json.items.length) { err('empty'); return; }
                var tracks = json.items.map(function (d) {
                    var voice = d.voiceStudio || d.voiceType || '';
                    return {
                        voice: voice,
                        season: d.season != null ? d.season : null,
                        episode: d.episode != null ? d.episode : null,
                        title: d.season != null ? 'S' + d.season + 'E' + d.episode + (voice ? ' · ' + voice : '') : voice,
                        qualities: ['Auto'],
                        resolve: function (q, cb, e2) {
                            getJSON(self.base + 'video/' + d.vkId, function (r) {
                                var s = r && r.sources;
                                if (!s) { e2('no sources'); return; }
                                // Prefer HLS: progressive MP4s are cross-origin and
                                // can reject the browser's Referer. Quality is handled
                                // by hls.js / the bridge bitrate cap.
                                var order = ['hlsUrl', 'mpegFullHdUrl', 'mpegHighUrl', 'mpegMediumUrl'];
                                for (var i = 0; i < order.length; i++) if (s[order[i]]) { cb(s[order[i]]); return; }
                                e2('no url');
                            }, e2);
                        }
                    };
                });
                ok({ isSerial: !!json.isSerial, tracks: tracks });
            }, err);
        }
    };

    var Filmix = {
        id: 'filmix',
        title: 'Filmix',
        app: '/filmix/', // nginx proxy on the Lampa origin (sets app User-Agent + CORS)

        // Device id must stay stable across requests within one Lampa install —
        // regenerating it per-request made every search/post call look like a
        // brand new device to Filmix, which breaks any session/PRO+ binding
        // tied to user_dev_id.
        devId: function () {
            var id = Lampa.Storage.get('fastcdn_filmix_dev_id', '') + '';
            if (!id) {
                id = randomHex(16);
                Lampa.Storage.set('fastcdn_filmix_dev_id', id);
            }
            return id;
        },

        dev: function () {
            var token = Lampa.Storage.get('filmix_token', '') + '';
            return '?user_dev_id=' + this.devId() +
                '&user_dev_name=Xiaomi&user_dev_token=' + (token || 'aaaabbbbccccddddeeeeffffaaaabbbb') +
                '&user_dev_vendor=Xiaomi&user_dev_os=14&user_dev_apk=2.2.0&app_lang=ru-rRU';
        },

        isBlocked: function (file) {
            var link = (file && file.link ? file.link : '') + '';
            var tr = (file && (file.translation || file.translations) ? (file.translation || file.translations) : '') + '';
            return /abuse_/i.test(link) || /заблокирован/i.test(tr) || /заблокирован/i.test(link);
        },

        hasBlocked: function (pl, isSerial) {
            var self = this;
            if (!pl) return false;
            if (!isSerial) {
                var list = Array.isArray(pl) ? pl : Object.keys(pl).map(function (k) { return pl[k]; });
                return list.some(function (f) { return f && f.link && self.isBlocked(f); });
            }
            var sids = Object.keys(pl);
            for (var i = 0; i < sids.length; i++) {
                var season = pl[sids[i]] || {};
                var vids = Object.keys(season);
                for (var j = 0; j < vids.length; j++) {
                    var eps = season[vids[j]] || {};
                    var eids = Object.keys(eps);
                    for (var k = 0; k < eids.length; k++) {
                        var file = eps[eids[k]];
                        if (file && file.link && self.isBlocked(file)) return true;
                    }
                }
            }
            return false;
        },

        scoreCard: function (c, ids) {
            var n = norm(ids.title), no = norm(ids.original), year = ids.year;
            var ct = norm(c.title), co = norm(c.original_title);
            var s = 0;
            if (n) {
                if (ct === n || co === n) s += 5;
                else if (n.length >= 3 && (ct.indexOf(n) !== -1 || (co && co.indexOf(n) !== -1))) s += 2;
            }
            if (no && no !== n) {
                if (co === no || ct === no) s += 6;
                else if (no.length >= 3 && ((co && co.indexOf(no) !== -1) || ct.indexOf(no) !== -1)) s += 2;
                else if (s > 0 && co && co !== ct) s -= 2;
            }
            if (s > 0 && year && c.year) {
                var dy = Math.abs(parseInt(c.year, 10) - parseInt(year, 10));
                if (dy === 0) s += 3;
                else if (dy === 1) s += 1;
            }
            return s;
        },

        movieTracks: function (pl) {
            var out = [], self = this;
            var push = function (file, key) {
                if (!file || !file.link) return;
                if (self.isBlocked(file)) return;
                var qs = linkQualities(file.link);
                if (!qs.length && file.qualities) qs = file.qualities.filter(function (x) { return !isNaN(x); }).sort(function (a, b) { return b - a; });
                var best = qs[0] || qualityOf(file.link) || 0;
                out.push({
                    voice: file.translation || (key ? 'Озвучка ' + key : 'Озвучка'),
                    season: null, episode: null,
                    title: file.translation || 'Озвучка',
                    qualities: qs.length ? qs.map(function (x) { return x + 'p'; }) : [best ? best + 'p' : 'auto'],
                    _bestQ: best,
                    url: expandLink(file.link, best),
                    resolve: function (q, cb) { cb(expandLink(file.link, q)); }
                });
            };
            if (Array.isArray(pl)) pl.forEach(function (f) { push(f, null); });
            else if (pl && typeof pl === 'object') Object.keys(pl).forEach(function (k) { push(pl[k], k); });
            var best = {};
            out.forEach(function (e) {
                if (!best[e.voice] || (e._bestQ || 0) > (best[e.voice]._bestQ || 0)) best[e.voice] = e;
            });
            return Object.keys(best).map(function (k) { return best[k]; });
        },

        serialTracks: function (pl) {
            var out = [], self = this;
            Object.keys(pl).forEach(function (sid) {
                var season = pl[sid];
                Object.keys(season).forEach(function (vid) {
                    var eps = season[vid];
                    Object.keys(eps).forEach(function (eid) {
                        var file = eps[eid];
                        if (!file || !file.link) return;
                        if (self.isBlocked(file)) return;
                        var qs = linkQualities(file.link);
                        if (!qs.length) qs = (file.qualities || []).filter(function (x) { return !isNaN(x); }).sort(function (a, b) { return b - a; });
                        var best = qs[0] || qualityOf(file.link) || 0;
                        out.push({
                            voice: (file.translation || ('Озвучка ' + vid)),
                            season: parseInt(sid), episode: parseInt(eid),
                            title: 'S' + sid + 'E' + eid + ' · ' + (file.translation || 'озвучка'),
                            qualities: qs.length ? qs.map(function (x) { return x + 'p'; }) : [best ? best + 'p' : 'auto'],
                            url: expandLink(file.link, best),
                            resolve: function (q, cb) { cb(expandLink(file.link, q)); }
                        });
                    });
                });
            });
            return out;
        },

        fetch: function (ids, ok, err) {
            var self = this;
            var primary = ids.title || ids.original;
            if (!primary) { err('no title'); return; }
            var fallback = (ids.title && ids.original && norm(ids.original) && norm(ids.original) !== norm(ids.title))
                ? ids.original : '';

            function pickBest(cards) {
                if (!cards || !cards.length) return null;
                var scored = cards.map(function (c) {
                    return { c: c, s: self.scoreCard(c, ids) };
                }).sort(function (a, b) { return b.s - a.s; })[0];
                // A score of 0 means nothing actually matched title or year —
                // taking cards[0] anyway used to silently serve an unrelated
                // title instead of reporting "not found".
                return (scored && scored.s > 0) ? scored.c : null;
            }

            function loadPost(pick) {
                getJSON(self.app + 'post/' + pick.id + self.dev(), function (data) {
                    var pl = (data && data.player_links) || {};
                    var isSerial = !!(pl.playlist && Object.keys(pl.playlist).length);
                    var tracks = isSerial
                        ? self.serialTracks(pl.playlist)
                        : self.movieTracks(pl.movie);
                    if (!tracks.length) {
                        if (self.hasBlocked(isSerial ? pl.playlist : pl.movie, isSerial)) {
                            err({ reason: 'filmix_blocked' });
                        } else {
                            err('empty');
                        }
                        return;
                    }
                    ok({ isSerial: isSerial, tracks: tracks });
                }, err);
            }

            function trySearch(query, allowFallback) {
                getJSON(self.app + 'search' + self.dev() + '&story=' + encodeURIComponent(query), function (cards) {
                    var pick = pickBest(cards);
                    if (pick) { loadPost(pick); return; }
                    if (allowFallback && fallback) {
                        trySearch(fallback, false);
                        return;
                    }
                    err((!cards || !cards.length) ? 'no cards' : 'no match');
                }, err);
            }

            trySearch(primary, true);
        }
    };

    var SOURCES = [CDNVideoHub, Filmix];
    var byId = {};
    SOURCES.forEach(function (s) { byId[s.id] = s; });

    // Cache successful source listings only; stream resolution stays live.
    // The bounded TTL avoids stale catalog data and unbounded WebView memory.
    var sourceCache = Object.create(null), cacheKeys = [];
    function fetchSource(src, ids, ok, err) {
        var ttl = Number(Lampa.Storage.get('fastcdn_cache_seconds', 45));
        if (!(ttl > 0)) { src.fetch(ids, ok, err); return; }
        ttl = Math.min(120, ttl) * 1000;
        var key = src.id + ':' + JSON.stringify([ids.kp, ids.imdb, ids.title, ids.original, ids.year]);
        var cached = sourceCache[key];
        if (cached && Date.now() - cached.at < ttl) { ok(cached.data); return; }
        src.fetch(ids, function (res) {
            if (res && res.tracks && res.tracks.length) {
                var pos = cacheKeys.indexOf(key);
                if (pos !== -1) cacheKeys.splice(pos, 1);
                cacheKeys.push(key);
                sourceCache[key] = { at: Date.now(), data: res };
                while (cacheKeys.length > 12) delete sourceCache[cacheKeys.shift()];
            }
            ok(res);
        }, err);
    }

    /* ================================================================== *
     * UI template
     * ================================================================== */

    // Brand mark — circled play glyph. Shared by the movie-card button and the
    // track list; currentColor keeps it readable in both (both are white text).
    function logoSvg(size) {
        return '<svg style="height:' + size + ';width:' + size + '" viewBox="0 0 128 128" fill="none" xmlns="http://www.w3.org/2000/svg">' +
            '<circle cx="64" cy="64" r="56" stroke="currentColor" stroke-width="16"/>' +
            '<path d="M90.5 64.3827L50 87.7654L50 41L90.5 64.3827Z" fill="currentColor"/></svg>';
    }

    Lampa.Template.add('fastcdn_item',
        '<div class="online selector">' +
        '<div class="online__body">' +
        '<div style="position:absolute;left:0;top:-0.3em;width:2.4em;height:2.4em">' +
        logoSvg('2.4em') + '</div>' +
        '<div class="online__title" style="padding-left:2.1em">{title}</div>' +
        '<div class="online__quality" style="padding-left:3.4em">{quality}{info}</div>' +
        '</div></div>');

    function hasActiveFilmixPro() {
        if (!(Lampa.Storage.get('filmix_token', '') + '')) return false;
        var raw = Lampa.Storage.get('filmix_status', '');
        if (!raw) return false;
        try {
            var st = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (!st || (!st.is_pro && !st.is_pro_plus)) return false;
            if (st.pro_date && /^\d{4}-\d{2}-\d{2}/.test(st.pro_date)) {
                var today = new Date().toISOString().slice(0, 10);
                if (st.pro_date.slice(0, 10) < today) return false;
            }
            return true;
        } catch (e) {
            return false;
        }
    }

    function emptyReason(errors) {
        var fx = errors && errors.filmix;
        if (fx && fx.reason === 'filmix_blocked') {
            return hasActiveFilmixPro()
                ? 'FastCDN: заблокировано правообладателем на Filmix, в CDNVideoHub отсутствует'
                : 'FastCDN: заблокировано на Filmix (нет PRO+), в CDNVideoHub отсутствует';
        }
        return 'FastCDN: ничего не найдено';
    }

    /* ================================================================== *
     * Component
     * ================================================================== */

    function Component(object) {
        var self = this;
        var scroll = new Lampa.Scroll({ mask: true, over: true });
        var files = Lampa.Explorer ? new Lampa.Explorer(object) : new Lampa.Files(object);
        var filter = new Lampa.Filter(object);
        var last;
        var data = {};       // sourceId -> { isSerial, tracks, speed }
        var order = [];      // available sourceIds, fastest first
        var balanser = Lampa.Storage.get('fastcdn_balanser', '') + ''; // restore last choice; falls back to fastest if unavailable
        var choice = { voice: 0, season: 0, quality: 0 };
        var destroyed = false, timers = [], searchEpoch = 0;
        function schedule(fn, delay) {
            if (destroyed) return;
            var id = setTimeout(function () {
                timers = timers.filter(function (x) { return x !== id; });
                if (!destroyed) fn();
            }, delay);
            timers.push(id);
        }

        this.activity = null;
        this.create = function () {
            var _this = this;
            this.activity.loader(true);

            filter.onSearch = function (value) {
                Lampa.Activity.replace({ search: value, search_date: '', clarification: true });
            };
            filter.onBack = function () { _this.start(); };
            filter.render().find('.selector').on('hover:focus', function (e) {
                last = e.target;
                scroll.update($(e.target), true);
            });
            filter.onSelect = function (type, a, b) {
                if (type === 'sort') {
                    balanser = a.source;
                    Lampa.Storage.set('fastcdn_balanser', balanser);
                    choice.voice = 0; choice.season = 0; choice.quality = 0;
                    // Sources are already fetched once in this.search(); switching
                    // the balanser only needs to rebuild the list from cached
                    // `data`, not hit the network again for every source.
                    _this.buildList(order);
                    schedule(Lampa.Select.close, 10);
                } else if (type === 'filter') {
                    if (a.reset) { choice.voice = 0; choice.season = 0; choice.quality = 0; }
                    else if (a.stype === 'voice') choice.voice = b.index;
                    else if (a.stype === 'season') choice.season = b.index;
                    else if (a.stype === 'quality') choice.quality = b.index;
                    _this.applyFilter();
                }
            };
            filter.render().find('.filter--sort span').text('Балансер');
            filter.render().find('.filter--filter span').text('Озвучка / Качество');
            filter.render();
            if (typeof files.appendHead === 'function' && typeof files.appendFiles === 'function') {
                // Explorer layout: filter into the header, track list into the
                // files body, sized below the header so it scrolls.
                scroll.minus(files.render().find('.explorer__files-head'));
                files.appendHead(filter.render());
                files.appendFiles(scroll.render());
            } else {
                files.append(scroll.render());
                scroll.append(filter.render());
            }
            this.search();
            return this.render();
        };

        this.search = function () {
            var _this = this;
            var epoch = ++searchEpoch;
            this.activity.loader(true);
            var pending = SOURCES.length, results = {}, errors = {}, shown = false;
            var ids = idsOf(object.movie);
            SOURCES.forEach(function (src) {
                var started = Date.now(), settled = false;
                function finish(res, errInfo) {
                    if (settled || destroyed || epoch !== searchEpoch) return;
                    settled = true;
                    var available = !!(res && res.tracks && res.tracks.length);
                    if (available) {
                        // Do not mutate a shared cached response with per-request timing.
                        var entry = {};
                        for (var key in res) {
                            if (Object.prototype.hasOwnProperty.call(res, key)) entry[key] = res[key];
                        }
                        entry.speed = typeof entry.speed === 'number' ? entry.speed : Date.now() - started;
                        results[src.id] = entry;
                    } else if (errInfo) {
                        errors[src.id] = errInfo;
                    }
                    --pending;
                    // Render the first working source immediately; refresh the
                    // picker when another source arrives, without changing selection.
                    if (available) {
                        _this.ready(results, shown);
                        shown = true;
                    } else if (!pending && !shown) {
                        _this.empty(emptyReason(errors));
                    }
                }
                try {
                    fetchSource(src, ids, function (res) { finish(res, null); }, function (e) { finish(null, e); });
                } catch (e) {
                    log('source failed', src.id, e);
                    finish(null, e);
                }
            });
        };

        this.ready = function (results, incremental) {
            data = results;
            order = SOURCES.map(function (s) { return s.id; })
                .filter(function (id) { return data[id] && data[id].tracks && data[id].tracks.length; })
                .sort(function (a, b) { return (data[a].speed || 0) - (data[b].speed || 0); });
            if (!order.length) { this.empty('FastCDN: ничего не найдено'); return; }
            if (order.indexOf(balanser) === -1) balanser = order[0];
            log('sources available (fastest first):', order.map(function (id) { return id + ' ' + (data[id].speed || 0) + 'ms'; }).join(', '));
            if (incremental) {
                // A late source only updates the source picker. Rebuilding the
                // track list here would interrupt focus or the playback menu.
                filter.set('sort', order.map(function (id) {
                    var ms = data[id].speed ? ' · ' + data[id].speed + ' мс' : '';
                    return { title: byId[id].title + ms, source: id, selected: id === balanser };
                }));
                filter.chosen('sort', [byId[balanser].title]);
                return;
            }
            this.buildList(order);
        };

        this.buildList = function (keys) {
            var tracks = (data[balanser] || {}).tracks || [];
            var voices = unique(tracks.map(function (t) { return t.voice; }));
            var seasons = unique(tracks.filter(function (t) { return t.season != null; }).map(function (t) { return t.season; }));
            var qualities = unique(flatten(tracks.map(function (t) { return t.qualities; })));

            if (choice.voice >= voices.length) choice.voice = 0;
            if (choice.season >= seasons.length) choice.season = 0;
            if (choice.quality >= qualities.length) choice.quality = 0;

            var select = [{ title: Lampa.Lang.translate('torrent_parser_reset') || 'Сброс', reset: true }];
            if (voices.length) select.push(group('voice', 'Озвучка', voices, choice.voice));
            if (seasons.length) select.push(group('season', 'Сезон', seasons.map(function (s) { return 'Сезон ' + s; }), choice.season));
            if (qualities.length) select.push(group('quality', 'Качество', qualities, choice.quality));
            filter.set('filter', select);
            filter.set('sort', keys.map(function (id) {
                var ms = (data[id] && data[id].speed) ? ' · ' + data[id].speed + ' мс' : '';
                return { title: byId[id].title + ms, source: id, selected: id === balanser };
            }));
            filter.chosen('sort', [byId[balanser].title]);
            filter.chosen('filter', chosenText(voices, seasons, qualities));

            this.appendList(tracks, voices, seasons, qualities);
            this.activity.loader(false);
            Lampa.Controller.toggle('content');
        };

        this.applyFilter = function () { this.buildList(order); };

        this.appendList = function (tracks, voices, seasons, qualities) {
            scroll.body().find('.online').remove();
            var _this = this;
            var list = tracks.filter(function (t) {
                if (voices.length && t.voice !== voices[choice.voice]) return false;
                if (seasons.length && t.season != null && t.season !== seasons[choice.season]) return false;
                return true;
            });
            if (!list.length) { this.empty('FastCDN: пусто'); return; }
            list.forEach(function (t) {
                var item = Lampa.Template.get('fastcdn_item', {
                    title: t.title,
                    quality: selectTrackQuality(t, qualities, choice.quality),
                    info: ' / ' + byId[balanser].title
                });
                item.on('hover:enter', function () {
                    var items = [{ title: '▶ Смотреть в браузере', action: 'browser' }];
                    if (Lampa.Storage.get('fastcdn_mpv', true) !== false) {
                        items.push({ title: '🖥 Открыть в MPV (bridge)', action: 'mpv' });
                    }
                    if (items.length === 1) { _this.play(t, qualities, 'browser'); return; }
                    Lampa.Select.show({
                        title: 'FastCDN',
                        items: items,
                        onSelect: function (a) {
                            Lampa.Controller.toggle('content');
                            _this.play(t, qualities, a.action);
                        },
                        onBack: function () { Lampa.Controller.toggle('content'); }
                    });
                });
                item.on('hover:focus', function (e) { last = e.target; scroll.update($(e.target), true); });
                _this.append(item);
            });

        };

        this.append = function (item) { scroll.append(item); };

        this.play = function (t, qualities, mode) {
            var q = selectTrackQuality(t, qualities, choice.quality);
            Lampa.Noty.show('FastCDN: получение потока...');
            var done = function (url) {
                if (destroyed || !url || hasQualityPlaceholder(url)) {
                    if (!destroyed) Lampa.Noty.show('FastCDN: некорректная ссылка потока');
                    return;
                }
                if (mode === 'mpv') {
                    toMpvUrl(url, t.title, object.movie);
                    return;
                }
                Lampa.Player.play({ title: t.title, url: url, fastcdn: true });
                Lampa.Player.playlist([{ title: t.title, url: url }]);
            };
            if (t.resolve) { t.resolve(q, done, function () { if (!destroyed) Lampa.Noty.show('FastCDN: поток не получен'); }); return; }
            if (t.url) { done(t.url); return; }
        };

        this.loading = function (status) { this.activity.loader(status); };
        this.empty = function (text) {
            this.activity.loader(false);
            scroll.body().find('.online').remove();
            var box = $('<div class="online selector"><div class="online__body"><div class="online__title"></div></div></div>');
            box.find('.online__title').text(text);
            scroll.append(box);
        };
        this.reset = function () {};
        this.saveChoice = function () {};
        this.pause = function () {};
        this.stop = function () {};
        this.render = function () { return files.render(); };
        this.destroy = function () {
            destroyed = true;
            ++searchEpoch;
            timers.forEach(clearTimeout);
            timers = [];
            scroll.destroy();
            files.destroy();
        };
        this.back = function () { Lampa.Activity.backward(); };

        this.start = function () {
            var _this = this;
            if (Lampa.Activity.active().activity !== this.activity) return;
            Lampa.Controller.add('content', {
                toggle: function () {
                    Lampa.Controller.collectionSet(scroll.render(), files.render());
                    Lampa.Controller.collectionFocus(last || false, scroll.render());
                },
                up: function () {
                    if (Navigator.canmove('up')) Navigator.move('up');
                    else Lampa.Controller.toggle('head');
                },
                down: function () { Navigator.move('down'); },
                right: function () {
                    if (Navigator.canmove('right')) Navigator.move('right');
                    else filter.show('Фильтр', 'filter');
                },
                left: function () {
                    if (Navigator.canmove('left')) Navigator.move('left');
                    else Lampa.Controller.toggle('menu');
                },
                back: this.back.bind(this)
            });
            Lampa.Controller.toggle('content');
        };

        /* helpers */
        function unique(arr) { var o = []; arr.forEach(function (v) { if (v != null && o.indexOf(v) === -1) o.push(v); }); return o; }
        function flatten(a) { var o = []; a.forEach(function (x) { (x || []).forEach(function (v) { if (o.indexOf(v) === -1) o.push(v); }); }); return o; }
        function group(stype, title, items, selIndex) {
            return {
                title: title, stype: stype, subtitle: items[selIndex],
                items: items.map(function (t, i) { return { title: t, selected: i === selIndex, index: i }; })
            };
        }
        function chosenText(voices, seasons, qualities) {
            var out = [];
            if (voices.length) out.push('Озвучка: ' + voices[choice.voice]);
            if (seasons.length) out.push('Сезон: ' + seasons[choice.season]);
            if (qualities.length) out.push('Качество: ' + qualities[choice.quality]);
            return out;
        }
    }

    function idsOf(movie) {
        var src = (Lampa.Storage.get('source') || '') + '';
        var kp = movie.kinopoisk_id || movie.kp_id || movie.kinopoiskId || null;
        // Only trust movie.id as a Kinopoisk id on sources that are actually
        // Kinopoisk-based. Both 'tmdb' and 'cub' (TMDB proxied via CUB) carry
        // TMDB IDs in movie.id — querying CDNVideoHub with aggr=kp on a TMDB ID
        // returns either nothing (blocking IMDb fallback) or an unrelated title.
        if (!kp && /^(kp|kinopoisk)$/i.test(src)) kp = movie.id;
        var date = movie.release_date || movie.first_air_date || movie.last_air_date || '';
        return {
            kp: kp,
            imdb: movie.imdb_id || movie.imdb || null,
            title: movie.title || movie.name || '',
            original: movie.original_title || movie.original_name || '',
            year: parseInt((date + '').slice(0, 4)) || movie.year || null
        };
    }

    /* ================================================================== *
     * Registration: own component + button on the movie card
     * ================================================================== */

    Lampa.Component.add('fastcdn', Component);

    function loadOnline(movie) {
        Lampa.Activity.push({
            url: '',
            title: 'FastCDN',
            component: 'fastcdn',
            search: movie.title || movie.name,
            search_one: movie.title || movie.name,
            movie: movie,
            page: 1
        });
    }

    function addButton() {
        Lampa.Listener.follow('full', function (e) {
            if (e.type !== 'complite') return;
            var render = e.object.activity.render();
            if (render.find('.view--fastcdn').length) return;
            var btn = $('<div class="full-start__button selector view--fastcdn">' + logoSvg('1.7em') + '<span>Fast CDN</span></div>');
            btn.on('hover:enter', function () { loadOnline(e.data.movie); });
            var host = render.find('.view--online_mod');
            if (!host.length) host = render.find('.view--torrent');
            if (host.length) host.after(btn);
            else render.find('.full-start__buttons').append(btn);
        });
    }

    if (window.appready) addButton();
    else Lampa.Listener.follow('app', function (e) { if (e.type === 'ready') addButton(); });

    /* ================================================================== *
     * Self-update
     * ================================================================== */

    // Lampa re-fetches every plugin on each app start, so a released version is
    // picked up on the next launch. This additionally updates a *running*
    // session: we read the canonical @latest URL back (cache-busted) and reload
    // once when it is newer. The release flow purges jsDelivr's @latest cache,
    // so the reload really gets the new file. The install URL stays @latest
    // forever — no reinstall and no per-version URL changes for the user.
    var UPDATE_URL = 'https://cdn.jsdelivr.net/gh/tolipoff-git/lampa-fastcdn@latest/fastcdn.js';

    function compareVersion(a, b) {
        var x = a.split('.').map(Number), y = b.split('.').map(Number);
        for (var i = 0; i < 3; i++) {
            if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
        }
        return 0;
    }

    function checkUpdate() {
        if (typeof fetch !== 'function') return;
        fetch(UPDATE_URL + '?ts=' + Date.now(), { cache: 'no-store' }).then(function (r) {
            return r.ok ? r.text() : '';
        }).then(function (code) {
            var m = (code || '').match(/VERSION\s*=\s*'([0-9]+\.[0-9]+\.[0-9]+)'/);
            if (!m || compareVersion(m[1], VERSION) <= 0) return;

            var seen = false;
            try { seen = !!sessionStorage.getItem('fastcdn_upd_' + m[1]); } catch (e) {}

            if (seen) return;

            log('update available:', m[1], '(running', VERSION + ')');

            // Never yank the page out from under playback; next app start updates it.
            if (Lampa.Player && Lampa.Player.opened && Lampa.Player.opened()) {
                log('player is open — will update on next start');
                return;
            }

            try { sessionStorage.setItem('fastcdn_upd_' + m[1], '1'); } catch (e) {}
            Lampa.Noty.show('FastCDN: обновление v' + m[1] + ' — перезагрузка...');
            setTimeout(function () { location.reload(); }, 2500);
        }).catch(function () {});
    }

    log('v' + VERSION + ' loaded; sources:', SOURCES.map(function (s) { return s.id; }).join(','));

    // Show the running version in the browser tab title, so it is obvious at a
    // glance which build is active (and whether an update has landed). Lampa
    // rewrites the title on navigation, so a MutationObserver keeps the suffix.
    function tagTitle() {
        var suffix = ' · FastCDN v' + VERSION;
        if (document.title.indexOf(suffix) !== -1) return;
        document.title = document.title.replace(/ · FastCDN v[0-9.]+$/, '') + suffix;
    }
    tagTitle();
    try {
        var titleEl = document.querySelector('title');
        if (titleEl && window.MutationObserver) {
            new MutationObserver(tagTitle).observe(titleEl, { childList: true, characterData: true, subtree: true });
        }
    } catch (e) {}

    setTimeout(checkUpdate, 5000);
})();
