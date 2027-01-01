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

const Lockdown = () => {
  const [lockdown, setLockdown] = useState(null);
  const [error, setError] = useState(null);
  const [status, setStatus] = useState(null);
  const [saving, setSaving] = useState(false);
  const { user } = useAuthUser();
  const avatarPath =
    user && user.avatar
      ? `${window.ADMIN_ENV.BASE_ENDPOINT}/avatars/${user.id}/${user.avatar}.png`
      : DefaultAvatar;

  useEffect(() => {
    fetch(`${window.ADMIN_ENV.API_ENDPOINT}/admin/lockdown`, {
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

        setLockdown({ ...LOCKDOWN_DEFAULTS, ...config.lockdown });
      })
      .catch((err) => {
        setError(err.message);
      });
  }, []);

  const set = (key, value) => {
    setStatus(null);
    setLockdown((prev) => ({ ...prev, [key]: value }));
  };

  const save = () => {
    setSaving(true);
    setError(null);
    setStatus(null);

    fetch(`${window.ADMIN_ENV.API_ENDPOINT}/admin/lockdown`, {
      method: 'POST',
      headers: {
        Authorization: localStorage.getItem('token').replace(/"/g, ''),
        Cookie: 'release_date=october_5_2017;',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(lockdown),
    })
      .then(async (response) => {
        if (response.ok) {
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

  const numberField = (label, key, min, max) => (
    <div className='mainPage-main-components-sidebar-infoLine pd2'>
      <div className='mainPage-main-components-sidebar-label'>{label}</div>
      <input
        className='input-field'
        type='number'
        min={min}
        max={max}
        value={lockdown[key] ?? 0}
        onChange={(e) => set(key, Math.min(max, Math.max(min, parseInt(e.target.value) || 0)))}
      />
    </div>
  );

  const toggle = (label, key) => (
    <div className='mainPage-main-components-sidebar-infoLine pd2 settings-toggle'>
      <div className='mainPage-main-components-sidebar-label'>{label}</div>
      <input
        className='settings-checkbox'
        type='checkbox'
        checked={!!lockdown[key]}
        onChange={(e) => set(key, e.target.checked)}
      />
    </div>
  );

  return (
    <>
      <div style={{ display: 'flex', flex: 1, minHeight: '100vh' }}>
        <div className='mainPage-container'>
          <Sidebar active='Lockdown' />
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
                {lockdown && (
                  <>
                    <div className='mainPage-main-components-infoCard'>
                      <div className='mainPage-main-components-infoCard-header'>
                        Instance Lockdown
                      </div>
                      <div
                        className='mainPage-main-components-infoCard-components'
                        style={{ flexDirection: 'column', overflowX: 'clip' }}
                      >
                        {toggle('Lockdown Enabled', 'enabled')}
                        {toggle('Block Registrations', 'block_registrations')}
                        {numberField(
                          'Rate Limit Divisor (limits are divided by this)',
                          'ratelimit_divisor',
                          1,
                          100,
                        )}
                        {numberField(
                          'Global Slowdown (ms added to every request)',
                          'slowdown_ms',
                          0,
                          10000,
                        )}
                      </div>
                    </div>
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

export default Lockdown;
