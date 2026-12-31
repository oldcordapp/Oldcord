import { useEffect, useState } from 'react';

import DefaultAvatar from '../../assets/default-avatar.png';
import { useAuthUser } from '../context/AuthContext';
import Avatar from './avatar';
import Sidebar from './sidebar';

const LOCKDOWN_DEFAULTS = {
  enabled: false,
  block_registrations: true,
  ratelimit_divisor: 5,
  slowdown_ms: 1000,
};

const toList = (text) =>
  text
    .split(/[\n,]/)
    .map((x) => x.trim())
    .filter(Boolean);

const Settings = () => {
  const [data, setData] = useState(null);
  const [original, setOriginal] = useState(null);
  const [flagsText, setFlagsText] = useState('');
  const [trustedText, setTrustedText] = useState('');
  const [error, setError] = useState(null);
  const [status, setStatus] = useState(null);
  const [saving, setSaving] = useState(false);
  const { user } = useAuthUser();
  const avatarPath =
    user && user.avatar
      ? `${window.ADMIN_ENV.BASE_ENDPOINT}/avatars/${user.id}/${user.avatar}.png`
      : DefaultAvatar;

  useEffect(() => {
    fetch(`${window.ADMIN_ENV.API_ENDPOINT}/admin/settings`, {
      headers: {
        Authorization: localStorage.getItem('token').replace(/"/g, ''),
        Cookie: 'release_date=october_5_2017;',
      },
    })
      .then((response) => response.json())
      .then((config) => {
        if (config.code >= 400) {
          setError(config.message);
          return;
        }

        const loaded = { ...config, lockdown: { ...LOCKDOWN_DEFAULTS, ...config.lockdown } };

        setData(loaded);
        setOriginal(loaded);
        setFlagsText((loaded.instance?.flags ?? []).join('\n'));
        setTrustedText((loaded.trusted_users ?? []).join('\n'));
      })
      .catch((err) => {
        setError(err.message);
      });
  }, []);

  const set = (path, value) => {
    setStatus(null);
    setData((prev) => {
      const next = structuredClone(prev);
      let target = next;

      for (const key of path.slice(0, -1)) {
        target[key] ??= {};
        target = target[key];
      }

      target[path[path.length - 1]] = value;

      return next;
    });
  };

  const save = () => {
    const body = {
      default_client_build: data.default_client_build,
      require_release_date_cookie: !!data.require_release_date_cookie,
      trusted_users: toList(trustedText),
      instance: {
        name: data.instance?.name,
        description: data.instance?.description ?? '',
        flags: toList(flagsText),
      },
      ratelimit_config: { enabled: !!data.ratelimit_config?.enabled },
      lockdown: data.lockdown,
    };

    if (data.token_secret !== original.token_secret) body.token_secret = data.token_secret;
    if (data.ack_secret !== original.ack_secret) body.ack_secret = data.ack_secret;

    setSaving(true);
    setError(null);
    setStatus(null);

    fetch(`${window.ADMIN_ENV.API_ENDPOINT}/admin/settings`, {
      method: 'POST',
      headers: {
        Authorization: localStorage.getItem('token').replace(/"/g, ''),
        Cookie: 'release_date=october_5_2017;',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    })
      .then(async (response) => {
        if (response.ok) {
          setOriginal(data);
          setStatus('Saved. Changes are live on this node.');
          return;
        }

        const result = await response.json().catch(() => ({}));
        const { code: _code, ...fields } = result;

        setError(
          result.message ??
            Object.entries(fields)
              .map(([field, message]) => `${field}: ${message}`)
              .join(', '),
        );
      })
      .catch((err) => {
        setError(err.message);
      })
      .finally(() => {
        setSaving(false);
      });
  };

  const textField = (label, path, placeholder) => (
    <div className='mainPage-main-components-sidebar-infoLine pd2'>
      <div className='mainPage-main-components-sidebar-label'>{label}</div>
      <input
        className='input-field'
        maxLength={256}
        placeholder={placeholder}
        value={path.reduce((obj, key) => obj?.[key], data) ?? ''}
        onChange={(e) => set(path, e.target.value)}
      />
    </div>
  );

  const numberField = (label, path, min, max) => (
    <div className='mainPage-main-components-sidebar-infoLine pd2'>
      <div className='mainPage-main-components-sidebar-label'>{label}</div>
      <input
        className='input-field'
        type='number'
        min={min}
        max={max}
        value={path.reduce((obj, key) => obj?.[key], data) ?? 0}
        onChange={(e) => set(path, Math.min(max, Math.max(min, parseInt(e.target.value) || 0)))}
      />
    </div>
  );

  const toggle = (label, path) => (
    <div className='mainPage-main-components-sidebar-infoLine pd2 settings-toggle'>
      <div className='mainPage-main-components-sidebar-label'>{label}</div>
      <input
        className='settings-checkbox'
        type='checkbox'
        checked={!!path.reduce((obj, key) => obj?.[key], data)}
        onChange={(e) => set(path, e.target.checked)}
      />
    </div>
  );

  const listField = (label, value, setValue, placeholder) => (
    <div className='mainPage-main-components-sidebar-infoLine pd2'>
      <div className='mainPage-main-components-sidebar-label'>{label}</div>
      <textarea
        className='input-field settings-textarea'
        rows={4}
        placeholder={placeholder}
        value={value}
        onChange={(e) => {
          setStatus(null);
          setValue(e.target.value);
        }}
      />
    </div>
  );

  const card = (title, children) => (
    <div className='mainPage-main-components-infoCard'>
      <div className='mainPage-main-components-infoCard-header'>{title}</div>
      <div
        className='mainPage-main-components-infoCard-components'
        style={{ flexDirection: 'column', overflowX: 'clip' }}
      >
        {children}
      </div>
    </div>
  );

  return (
    <>
      <div style={{ display: 'flex', flex: 1, minHeight: '100vh' }}>
        <div className='mainPage-container'>
          <Sidebar active='Settings' />
          <div className='mainPage-main'>
            <div className='mainPage-main-header'>
              <Avatar
                path={avatarPath}
                style={{
                  right: '20px',
                  position: 'absolute',
                }}
              ></Avatar>
            </div>
            <div className='mainPage-main-components'>
              <div className='settings-cards'>
                {error && <div className='settings-message settings-error'>{error}</div>}
                {status && <div className='settings-message settings-status'>{status}</div>}
                {data && (
                  <>
                  {card(
                    'Instance Lockdown',
                    <>
                      {toggle('Lockdown Enabled', ['lockdown', 'enabled'])}
                      {toggle('Block Registrations', ['lockdown', 'block_registrations'])}
                      {numberField(
                        'Rate Limit Divisor (limits are divided by this)',
                        ['lockdown', 'ratelimit_divisor'],
                        1,
                        100,
                      )}
                      {numberField(
                        'Global Slowdown (ms added to every request)',
                        ['lockdown', 'slowdown_ms'],
                        0,
                        10000,
                      )}
                    </>,
                  )}
                  {card(
                    'Secrets',
                    <>
                      {textField('Token Secret', ['token_secret'], 'At least 16 characters')}
                      {textField('Ack Secret', ['ack_secret'], 'At least 16 characters')}
                    </>,
                  )}
                  {card(
                    'Instance',
                    <>
                      {textField('Name', ['instance', 'name'], 'Oldcord')}
                      {textField('Description', ['instance', 'description'], '')}
                      {textField('Default Client Build', ['default_client_build'], 'october_5_2017')}
                      {toggle('Require Release Date Cookie', ['require_release_date_cookie'])}
                      {toggle('Rate Limiting Enabled', ['ratelimit_config', 'enabled'])}
                      {listField('Flags (one per line)', flagsText, setFlagsText, 'NO_REGISTRATION')}
                      {listField(
                        'Trusted Users (one ID per line)',
                        trustedText,
                        setTrustedText,
                        '643945264868098049',
                      )}
                    </>,
                  )}
                  <div className='settings-actions'>
                    <button
                      className={`largeButton yes-button${saving ? ' disabled-btn' : ''}`}
                      disabled={saving}
                      onClick={save}
                    >
                      {saving ? 'Saving...' : 'Save Changes'}
                    </button>
                  </div>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </>
  );
};

export default Settings;
