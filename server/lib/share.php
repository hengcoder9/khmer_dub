<?php
// Connected publishing accounts (YouTube / Facebook Page / TikTok) for "Share" after export.
//   1. app  POST share/connect/start {platform}  → { state, url }      (signed-in user)
//   2. browser: share/web?state=…  → the platform's consent screen
//   3. platform → share/callback/<platform>  → tokens stored encrypted for that user → ticket done
//   4. app  POST share/connect/poll {state}      → { done } / { pending }
//   5. app  POST share/token {platform}          → a fresh access token (refreshed here: the client secrets stay on the server)
// The video itself goes straight from the PC to the platform with that token, never through this server.
// Telegram is different: the app logs in to the user's own Telegram account (MTProto); the server only hands out
// the app's api_id / api_hash (my.telegram.org) and never sees the Telegram session.
declare(strict_types=1);

const SHARE_PLATFORMS = ['youtube', 'facebook', 'tiktok'];
const FB_GRAPH = 'https://graph.facebook.com/v24.0';

function share_migrate(): void
{
    static $done = false;
    if ($done) return;
    $done = true;
    if ((int)setting('schema_v', '1') >= 3) return;
    db()->exec("CREATE TABLE IF NOT EXISTS share_links (
      id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      user_id INT UNSIGNED NOT NULL,
      platform VARCHAR(12) NOT NULL,
      account_id VARCHAR(64) NOT NULL,
      account_name VARCHAR(190) NOT NULL DEFAULT '',
      avatar_url VARCHAR(600) NULL,
      access_enc TEXT NULL,
      refresh_enc TEXT NULL,
      expires_at DATETIME NULL,
      extra MEDIUMTEXT NULL,
      created_at DATETIME NOT NULL,
      updated_at DATETIME NOT NULL,
      UNIQUE KEY user_platform (user_id, platform)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
    db()->exec("CREATE TABLE IF NOT EXISTS share_tickets (
      state_hash CHAR(64) PRIMARY KEY,
      user_id INT UNSIGNED NOT NULL,
      platform VARCHAR(12) NOT NULL,
      verifier VARCHAR(128) NULL,
      done TINYINT NOT NULL DEFAULT 0,
      error VARCHAR(300) NULL,
      created_at DATETIME NOT NULL,
      expires_at DATETIME NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci");
    set_setting('schema_v', '3');
}

function share_redirect(string $platform): string
{
    return api_base() . 'share/callback/' . $platform;
}

function facebook_creds(): array
{
    return ['id' => trim((string)setting('facebook_app_id', '')), 'secret' => secret_setting('facebook_app_secret')];
}

function tiktok_creds(): array
{
    return ['key' => trim((string)setting('tiktok_client_key', '')), 'secret' => secret_setting('tiktok_client_secret')];
}

function tg_app_creds(): array
{
    return ['apiId' => (int)setting('telegram_api_id', '0'), 'apiHash' => secret_setting('telegram_api_hash')];
}

/** Which platforms the admin has set up. */
function share_configured(): array
{
    $g = google_creds();
    $f = facebook_creds();
    $t = tiktok_creds();
    $tg = tg_app_creds();
    return [
        'youtube' => $g['id'] !== '' && $g['secret'] !== '' && setting('youtube_enabled', '0') === '1',
        'facebook' => $f['id'] !== '' && $f['secret'] !== '',
        'tiktok' => $t['key'] !== '' && $t['secret'] !== '',
        'telegram' => $tg['apiId'] > 0 && $tg['apiHash'] !== '',
    ];
}

function share_link(int $uid, string $platform): ?array
{
    return row('SELECT * FROM share_links WHERE user_id = ? AND platform = ?', [$uid, $platform]);
}

function enc(?string $v): ?string
{
    return $v === null || $v === '' ? null : key_encrypt($v);
}

function dec(?string $v): string
{
    return $v ? (key_decrypt($v) ?? '') : '';
}

function share_save(int $uid, string $platform, array $a): void
{
    $exp = isset($a['expiresIn']) ? gmdate('Y-m-d H:i:s', time() + (int)$a['expiresIn'] - 60) : null;
    $old = share_link($uid, $platform);
    // Google only sends a refresh token on the first consent: keep the old one when none comes back
    $refresh = ($a['refresh'] ?? '') !== '' ? enc($a['refresh']) : ($old['refresh_enc'] ?? null);
    q('INSERT INTO share_links (user_id, platform, account_id, account_name, avatar_url, access_enc, refresh_enc, expires_at, extra, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON DUPLICATE KEY UPDATE account_id = VALUES(account_id), account_name = VALUES(account_name), avatar_url = VALUES(avatar_url),
         access_enc = VALUES(access_enc), refresh_enc = VALUES(refresh_enc), expires_at = VALUES(expires_at), extra = VALUES(extra), updated_at = VALUES(updated_at)', [
        $uid, $platform, mb_substr((string)$a['id'], 0, 64), mb_substr((string)($a['name'] ?? ''), 0, 190), $a['avatar'] ?? null,
        enc($a['access'] ?? null), $refresh, $exp, isset($a['extra']) ? json_encode($a['extra']) : null, now(), now(),
    ]);
}

/** What the app shows: configured platforms, connected accounts (never tokens). */
function share_status(int $uid): array
{
    $conf = share_configured();
    $out = [];
    foreach (SHARE_PLATFORMS as $p) {
        $l = share_link($uid, $p);
        $acc = null;
        if ($l) {
            $acc = ['id' => $l['account_id'], 'name' => $l['account_name'], 'avatar' => $l['avatar_url']];
            if ($p === 'facebook') {
                $pages = json_decode((string)$l['extra'], true)['pages'] ?? [];
                $acc['pages'] = array_map(fn($pg) => ['id' => $pg['id'], 'name' => $pg['name'], 'picture' => $pg['picture'] ?? null], $pages);
            }
        }
        $out[$p] = ['configured' => $conf[$p], 'account' => $acc];
    }
    $tg = tg_app_creds();
    $out['telegram'] = ['configured' => $conf['telegram'], 'apiId' => $conf['telegram'] ? $tg['apiId'] : 0, 'apiHash' => $conf['telegram'] ? $tg['apiHash'] : ''];
    return $out;
}

function share_ticket(string $state): ?array
{
    if (!preg_match('/^[a-f0-9]{64}$/', $state)) return null;
    return row('SELECT * FROM share_tickets WHERE state_hash = ? AND expires_at > ?', [hash('sha256', $state), now()]);
}

function share_start(int $uid, string $platform): array
{
    if (!in_array($platform, SHARE_PLATFORMS, true)) fail('Unknown platform');
    if (!share_configured()[$platform]) fail(ucfirst($platform) . ' posting is not set up yet. The admin adds it in Admin → Settings → Sharing.', 503);
    q('DELETE FROM share_tickets WHERE expires_at < ?', [now()]);
    $state = bin2hex(random_bytes(32));
    $verifier = null; // TikTok web apps (server redirect) do not use PKCE
    q('INSERT INTO share_tickets (state_hash, user_id, platform, verifier, created_at, expires_at) VALUES (?,?,?,?,?,?)', [
        hash('sha256', $state), $uid, $platform, $verifier, now(), gmdate('Y-m-d H:i:s', time() + TICKET_MINUTES * 60),
    ]);
    return ['state' => $state, 'url' => api_base() . 'share/web?state=' . $state, 'expiresIn' => TICKET_MINUTES * 60];
}

function share_done(string $state, ?string $error = null): void
{
    q('UPDATE share_tickets SET done = 1, error = ? WHERE state_hash = ?', [$error ? mb_substr($error, 0, 300) : null, hash('sha256', $state)]);
}

const PLATFORM_NAME = ['youtube' => 'YouTube', 'facebook' => 'Facebook', 'tiktok' => 'TikTok'];

/** Step 2: the page the app opened → the platform's consent screen. */
function share_web(): never
{
    $state = (string)($_GET['state'] ?? '');
    $t = share_ticket($state);
    if (!$t || $t['done']) auth_page('Link expired', '<p>This link was already used or is older than ' . TICKET_MINUTES . ' minutes. Go back to the app and try again.</p>', false);
    $p = $t['platform'];
    if ($p === 'youtube') {
        $url = 'https://accounts.google.com/o/oauth2/v2/auth?' . http_build_query([
            'client_id' => google_creds()['id'],
            'redirect_uri' => share_redirect('youtube'),
            'response_type' => 'code',
            'scope' => 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly',
            'access_type' => 'offline',
            'prompt' => 'consent select_account',
            'include_granted_scopes' => 'true',
            'state' => $state,
        ]);
    } elseif ($p === 'facebook') {
        $url = 'https://www.facebook.com/v24.0/dialog/oauth?' . http_build_query([
            'client_id' => facebook_creds()['id'],
            'redirect_uri' => share_redirect('facebook'),
            'state' => $state,
            'response_type' => 'code',
            'scope' => 'pages_show_list,pages_read_engagement,pages_manage_posts',
        ]);
    } else {
        $url = 'https://www.tiktok.com/v2/auth/authorize/?' . http_build_query([
            'client_key' => tiktok_creds()['key'],
            'redirect_uri' => share_redirect('tiktok'),
            'state' => $state,
            'response_type' => 'code',
            'scope' => 'user.info.basic,video.upload',
        ]);
    }
    header('Location: ' . $url);
    exit;
}

function share_fail_page(string $state, string $platform, string $msg): never
{
    share_done($state, $msg);
    auth_page('Could not connect ' . PLATFORM_NAME[$platform], '<p>' . htmlspecialchars($msg) . '</p>', false);
}

/** Step 3: the platform sends the user back with ?code&state. */
function share_callback(string $platform): never
{
    $state = (string)($_GET['state'] ?? '');
    $t = share_ticket($state);
    if (!$t || $t['done'] || $t['platform'] !== $platform) auth_page('Link expired', '<p>Go back to the app and try again.</p>', false);
    if (!empty($_GET['error']) || empty($_GET['code'])) share_fail_page($state, $platform, 'Canceled — nothing was connected. (' . (string)($_GET['error_description'] ?? $_GET['error'] ?? 'no code') . ')');
    $uid = (int)$t['user_id'];
    $code = (string)$_GET['code'];
    try {
        $acc = match ($platform) {
            'youtube' => youtube_connect($code),
            'facebook' => facebook_connect($code),
            'tiktok' => tiktok_connect($code),
        };
        share_save($uid, $platform, $acc);
        audit($uid, 'share.connect', "user:$uid", ['platform' => $platform, 'account' => $acc['name'] ?? '']);
        share_done($state);
        auth_page(PLATFORM_NAME[$platform] . ' connected', '<p><b>' . htmlspecialchars((string)($acc['name'] ?? '')) . '</b> is connected to KhmerDub Studio. Go back to the app — you can close this tab.</p>');
    } catch (Throwable $e) {
        share_fail_page($state, $platform, $e->getMessage());
    }
}

function youtube_connect(string $code): array
{
    $g = google_creds();
    [$c, $tok] = http_post_form('https://oauth2.googleapis.com/token', [
        'code' => $code, 'client_id' => $g['id'], 'client_secret' => $g['secret'], 'redirect_uri' => share_redirect('youtube'), 'grant_type' => 'authorization_code',
    ]);
    if ($c !== 200 || empty($tok['access_token'])) throw new RuntimeException('Google did not accept it: ' . ($tok['error_description'] ?? $tok['error'] ?? "HTTP $c"));
    if (!str_contains((string)($tok['scope'] ?? ''), 'youtube.upload')) throw new RuntimeException('Tick the box "Manage your YouTube videos" on the Google screen, then try again.');
    [$c2, $ch] = http_get_json('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', $tok['access_token']);
    $item = $ch['items'][0] ?? null;
    if ($c2 !== 200) throw new RuntimeException('Could not read your YouTube channel: ' . ($ch['error']['message'] ?? "HTTP $c2"));
    if (!$item) throw new RuntimeException('This Google account has no YouTube channel yet. Create one on youtube.com, then connect again.');
    return [
        'id' => $item['id'], 'name' => $item['snippet']['title'] ?? 'YouTube', 'avatar' => $item['snippet']['thumbnails']['default']['url'] ?? null,
        'access' => $tok['access_token'], 'refresh' => $tok['refresh_token'] ?? '', 'expiresIn' => (int)($tok['expires_in'] ?? 3600),
    ];
}

function facebook_connect(string $code): array
{
    $f = facebook_creds();
    [$c, $tok] = http_get_json(FB_GRAPH . '/oauth/access_token?' . http_build_query(['client_id' => $f['id'], 'client_secret' => $f['secret'], 'redirect_uri' => share_redirect('facebook'), 'code' => $code]));
    if ($c !== 200 || empty($tok['access_token'])) throw new RuntimeException('Facebook did not accept it: ' . ($tok['error']['message'] ?? "HTTP $c"));
    // long-lived user token → page tokens that do not expire
    [, $long] = http_get_json(FB_GRAPH . '/oauth/access_token?' . http_build_query(['grant_type' => 'fb_exchange_token', 'client_id' => $f['id'], 'client_secret' => $f['secret'], 'fb_exchange_token' => $tok['access_token']]));
    $user = $long['access_token'] ?? $tok['access_token'];
    [, $me] = http_get_json(FB_GRAPH . '/me?fields=id,name,picture&access_token=' . urlencode($user));
    [$c3, $acc] = http_get_json(FB_GRAPH . '/me/accounts?fields=id,name,access_token,picture&limit=100&access_token=' . urlencode($user));
    if ($c3 !== 200) throw new RuntimeException('Could not read your Pages: ' . ($acc['error']['message'] ?? "HTTP $c3"));
    $pages = [];
    foreach ($acc['data'] ?? [] as $pg) {
        if (empty($pg['access_token'])) continue;
        $pages[] = ['id' => (string)$pg['id'], 'name' => (string)$pg['name'], 'picture' => $pg['picture']['data']['url'] ?? null, 'token' => key_encrypt((string)$pg['access_token'])];
    }
    if (!$pages) throw new RuntimeException('No Facebook Page was shared. Facebook can post videos only to Pages (not to a personal profile): create a Page, or tick your Pages on the Facebook screen, then connect again.');
    return ['id' => (string)($me['id'] ?? 'fb'), 'name' => (string)($me['name'] ?? 'Facebook'), 'avatar' => $me['picture']['data']['url'] ?? null, 'access' => $user, 'expiresIn' => (int)($long['expires_in'] ?? 5184000), 'extra' => ['pages' => $pages]];
}

function tiktok_connect(string $code): array
{
    $t = tiktok_creds();
    [$c, $tok] = http_post_form('https://open.tiktokapis.com/v2/oauth/token/', [
        'client_key' => $t['key'], 'client_secret' => $t['secret'], 'code' => $code, 'grant_type' => 'authorization_code', 'redirect_uri' => share_redirect('tiktok'),
    ]);
    if ($c !== 200 || empty($tok['access_token'])) throw new RuntimeException('TikTok did not accept it: ' . ($tok['error_description'] ?? $tok['error'] ?? "HTTP $c"));
    [, $info] = http_get_json('https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,avatar_url', $tok['access_token']);
    $u = $info['data']['user'] ?? [];
    return ['id' => (string)($tok['open_id'] ?? $u['open_id'] ?? 'tt'), 'name' => (string)($u['display_name'] ?? 'TikTok'), 'avatar' => $u['avatar_url'] ?? null, 'access' => $tok['access_token'], 'refresh' => $tok['refresh_token'] ?? '', 'expiresIn' => (int)($tok['expires_in'] ?? 86400)];
}

function share_poll(int $uid, string $state): array
{
    $t = share_ticket($state);
    if (!$t || (int)$t['user_id'] !== $uid) fail('Connecting timed out — try again', 410);
    if (!$t['done']) return ['pending' => true];
    q('DELETE FROM share_tickets WHERE state_hash = ?', [$t['state_hash']]);
    if ($t['error']) fail((string)$t['error'], 400);
    return ['done' => true, 'status' => share_status($uid)];
}

/** Step 5: a working access token for an upload (refreshed when needed). */
function share_token(int $uid, string $platform, string $pageId = ''): array
{
    $l = share_link($uid, $platform);
    if (!$l) fail(PLATFORM_NAME[$platform] . ' is not connected', 404);
    if ($platform === 'facebook') {
        foreach (json_decode((string)$l['extra'], true)['pages'] ?? [] as $pg) {
            if ($pageId === '' || $pg['id'] === $pageId) return ['accessToken' => dec($pg['token']), 'pageId' => $pg['id'], 'pageName' => $pg['name']];
        }
        fail('That Page is not connected any more — connect Facebook again', 404);
    }
    $fresh = $l['expires_at'] && strtotime($l['expires_at'] . ' UTC') > time() + 300;
    if ($fresh) return ['accessToken' => dec($l['access_enc']), 'accountId' => $l['account_id']];
    $refresh = dec($l['refresh_enc']);
    if ($refresh === '') fail(PLATFORM_NAME[$platform] . ' sign-in has expired — connect it again', 401);
    if ($platform === 'youtube') {
        $g = google_creds();
        [$c, $tok] = http_post_form('https://oauth2.googleapis.com/token', ['client_id' => $g['id'], 'client_secret' => $g['secret'], 'refresh_token' => $refresh, 'grant_type' => 'refresh_token']);
    } else {
        $t = tiktok_creds();
        [$c, $tok] = http_post_form('https://open.tiktokapis.com/v2/oauth/token/', ['client_key' => $t['key'], 'client_secret' => $t['secret'], 'refresh_token' => $refresh, 'grant_type' => 'refresh_token']);
    }
    if ($c !== 200 || empty($tok['access_token'])) {
        // revoked in the platform's settings, or expired: the user has to connect again
        q('UPDATE share_links SET access_enc = NULL, refresh_enc = NULL, expires_at = NULL WHERE id = ?', [$l['id']]);
        fail(PLATFORM_NAME[$platform] . ' sign-in has expired or was removed — connect it again', 401);
    }
    q('UPDATE share_links SET access_enc = ?, refresh_enc = COALESCE(?, refresh_enc), expires_at = ?, updated_at = ? WHERE id = ?', [
        key_encrypt($tok['access_token']), enc($tok['refresh_token'] ?? null), gmdate('Y-m-d H:i:s', time() + (int)($tok['expires_in'] ?? 3600) - 60), now(), $l['id'],
    ]);
    return ['accessToken' => $tok['access_token'], 'accountId' => $l['account_id']];
}

function share_disconnect(int $uid, string $platform): void
{
    $l = share_link($uid, $platform);
    if (!$l) return;
    // best effort: also take the app's access away on the platform's side
    $tok = dec($l['refresh_enc']) ?: dec($l['access_enc']);
    if ($tok !== '') {
        if ($platform === 'youtube') http_post_form('https://oauth2.googleapis.com/revoke', ['token' => $tok]);
        if ($platform === 'tiktok') {
            $t = tiktok_creds();
            http_post_form('https://open.tiktokapis.com/v2/oauth/revoke/', ['client_key' => $t['key'], 'client_secret' => $t['secret'], 'token' => dec($l['access_enc'])]);
        }
    }
    q('DELETE FROM share_links WHERE id = ?', [$l['id']]);
    audit($uid, 'share.disconnect', "user:$uid", ['platform' => $platform]);
}
