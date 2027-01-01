import { useEffect, useRef, useState } from 'react';

import DefaultAvatar from '../../assets/default-avatar.png';
import Ic_dots from '../../assets/ic_dots.svg?react';
import Confirmation from '../modals/confirmation';
import InputSingle from '../modals/inputsingle';
import Checklist, { USER_FLAGS, flagsToKeys } from './checklist';
import Dropdown from './dropdown';
import Member from './member';
import Paginator from './paginator';
import Relationship from './relationship';

const User = ({ data }) => {
  const [confirmation, setConfirmation] = useState(null);
  const [inputPopup, setInputPopup] = useState(null);
  const [popoutContextMenu, setPopoutContextMenu] = useState(null);
  const closeConfirmation = () => setConfirmation(null);
  const closeInputPopup = () => setInputPopup(null);
  const dropdownRef = useRef(null);

  const user_data = JSON.parse(localStorage.getItem('user_data'));

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(null);

  const startEditing = () => {
    setDraft({
      username: data.username,
      discriminator: data.discriminator,
      email: data.email,
      verified: data.verified,
      flags: data.flags ?? 0,
    });
    setEditing(true);
  };

  const cancelEditing = () => {
    setDraft(null);
    setEditing(false);
  };

  const updateDraft = (changes) => setDraft((prev) => ({ ...prev, ...changes }));

  const toggleFlag = (key) => {
    const flag = USER_FLAGS.find((option) => option.key === key);
    if (!flag) return;
    setDraft((prev) => ({ ...prev, flags: prev.flags ^ flag.bit }));
  };

  const saveUser = () => {
    fetch(`${window.ADMIN_ENV.API_ENDPOINT}/admin/users/${data.id}`, {
      headers: {
        Authorization: localStorage.getItem('token').replace(/"/g, ''),
        'Content-Type': 'application/json',
        Cookie: 'release_date=october_5_2017;',
      },
      method: 'PATCH',
      body: JSON.stringify({
        username: draft.username,
        discriminator: draft.discriminator,
        email: draft.email,
        verified: draft.verified,
        flags: draft.flags,
      }),
    })
      .then(() => {
        location.reload();
      })
      .catch((error) => {
        console.log('failed to save user ' + error);
      });
  };

  const clearAvatar = () => {
    fetch(`${window.ADMIN_ENV.API_ENDPOINT}/admin/users/${data.id}/avatar`, {
      headers: {
        Authorization: localStorage.getItem('token').replace(/"/g, ''),
        'Content-Type': 'application/json',
        Cookie: 'release_date=october_5_2017;',
      },
      method: 'DELETE',
    })
      .then((response) => {
        if (!response.ok) {
          console.log('failed to clear avatar: ' + response.status);
        }

        location.reload();
      })
      .catch((error) => {
        console.log('failed to clear avatar: ' + error);
      });

    closeConfirmation();
  };

  const disableUser = (internal_reason) => {
    fetch(`${window.ADMIN_ENV.API_ENDPOINT}/admin/users/${data.id}/moderate/disable`, {
      headers: {
        Authorization: localStorage.getItem('token').replace(/"/g, ''),
        'Content-Type': 'application/json',
        Cookie: 'release_date=october_5_2017;',
      },
      method: 'POST',
      body: JSON.stringify({
        disabled_until: 'FOREVER',
        internal_reason: internal_reason,
      }),
    })
      .then((response) => {
        location.reload();
        //return response.json();
        /*.then((data) => {
            if (data.code > 400) {
               console.log("failed to disable user: " + data);
            }
        })
            */
      })
      .catch((error) => {
        console.log('failed to disable user ' + error);
      });

    closeConfirmation();
  };

  const reinstateUser = (internal_reason) => {
    fetch(`${window.ADMIN_ENV.API_ENDPOINT}/admin/users/${data.id}/moderate/enable`, {
      headers: {
        Authorization: localStorage.getItem('token').replace(/"/g, ''),
        'Content-Type': 'application/json',
        Cookie: 'release_date=october_5_2017;',
      },
      method: 'POST',
      body: JSON.stringify({
        internal_reason: internal_reason,
      }),
    })
      .then(() => {
        location.reload();
      })
      .catch((error) => {
        console.log('failed to reinstate user ' + error);
      });

    closeConfirmation();
  };

  const deleteUser = (internal_reason) => {
    fetch(`${window.ADMIN_ENV.API_ENDPOINT}/admin/users/${data.id}/moderate/delete`, {
      headers: {
        Authorization: localStorage.getItem('token').replace(/"/g, ''),
        'Content-Type': 'application/json',
        Cookie: 'release_date=october_5_2017;',
      },
      method: 'POST',
      body: JSON.stringify({
        internal_reason: internal_reason,
      }),
    })
      .then(() => {
        location.reload();
      })
      .catch((error) => {
        console.log('failed to delete user ' + error);
      });

    closeConfirmation();
  };

  useEffect(() => {
    const handleClickOutside = (event) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target)) {
        setPopoutContextMenu(null);
      }
    };

    if (popoutContextMenu) {
      document.addEventListener('mousedown', handleClickOutside);
    }

    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [popoutContextMenu]);

  const menuActions = [
    { name: 'Edit Info', not_implemented_yet: false, action: startEditing },
    {
      name: 'Clear Avatar',
      not_implemented_yet: !data.avatar || (user_data && user_data.id === data.id),
      action: () =>
        setConfirmation({
          summary: `Are you sure you want to clear "${data.username}"'s avatar? This permanently deletes their avatar files.`,
          onYes: clearAvatar,
        }),
    },
    {
      name: data.disabled_until ? 'Reinstate' : 'Disable',
      not_implemented_yet: user_data && user_data.id === data.id,
      action: () => {
        setInputPopup({
          summary: `Are you sure you want to ${data.disabled_until ? 'reinstate' : 'disable'} "${data.username}"?`,
          fieldType: 'text',
          field: `Internal Reason`,
          showFieldSpan: false,
          cancelName: `No`,
          onComplete: (internal_reason) => {
            if (data.disabled_until) {
              reinstateUser(internal_reason);
            } else {
              disableUser(internal_reason);
            }
          }, //to-do add support for temporary disabling
          completeName: `Yes`,
        });
      },
    },
    {
      name: 'Delete',
      not_implemented_yet: user_data && user_data.id === data.id,
      action: () => {
        setInputPopup({
          summary: `Are you sure you want to delete "${data.username}"?`,
          fieldType: 'text',
          field: `Internal Reason`,
          showFieldSpan: false,
          cancelName: `No`,
          onComplete: (internal_reason) => {
            deleteUser(internal_reason);
          },
          completeName: `Yes`,
        });
      },
    },
  ];

  const toRelationshipType = (type) => {
    const map = {
      0: 'Not Friends',
      1: 'Friends',
      2: 'Blocked',
      3: 'Incoming Friend Request',
      4: 'Outgoing Friend Request',
    };

    return map[type] ?? 'Unknown';
  };

  return (
    <>
      <div className='mainPage-main-components-sidebar'>
        <Ic_dots
          style={{
            width: '24px',
            height: '24px',
            fill: '#3834348a',
            position: 'absolute',
            right: '10px',
            top: '10px',
            cursor: 'pointer',
          }}
          onClick={() => {
            setPopoutContextMenu(popoutContextMenu ? null : menuActions);
          }}
        />
        {popoutContextMenu !== null ? (
          <div className='mainPage-main-components-popouts-container' ref={dropdownRef}>
            <div className='mainPage-main-popouts'>
              <Dropdown
                contextMenu={popoutContextMenu}
                onClose={() => setPopoutContextMenu(null)}
              />
            </div>
          </div>
        ) : (
          <></>
        )}
        <div className='mainPage-main-components-sidebar-guildAvatar'>
          <div
            className='guildAvatar avatar'
            style={{
              backgroundImage: `url('${data.avatar == null ? DefaultAvatar : `${window.ADMIN_ENV.BASE_ENDPOINT}/avatars/` + data.id + '/' + data.avatar + '.png'}`,
            }}
          ></div>
        </div>
        <div className='mainPage-main-components-sidebar-text'>
          {editing ? (
            <>
              <input
                className='admin-edit-input'
                value={draft.username}
                onChange={(e) => updateDraft({ username: e.target.value })}
              />
              <input
                className='admin-edit-input'
                value={draft.discriminator}
                onChange={(e) => updateDraft({ discriminator: e.target.value })}
              />
            </>
          ) : (
            <>
              {data.username}
              <span
                style={{
                  color: '#9099a4',
                  fontSize: '17px',
                }}
              >
                #{data.discriminator}
              </span>
            </>
          )}
        </div>
        <div className='mainPage-main-components-sidebar-separator'></div>
        <div className='mainPage-main-components-sidebar-infoLine'>
          <div className='mainPage-main-components-sidebar-label'>User ID</div>
          {data.id}
        </div>
        <div className='mainPage-main-components-sidebar-infoLine'>
          <div className='mainPage-main-components-sidebar-label'>User Since</div>
          {new Date(data.created_at).toLocaleDateString('en-US', {
            year: 'numeric',
            month: 'long',
            day: 'numeric',
          })}
        </div>
        <div className='mainPage-main-components-sidebar-infoLine'>
          <div className='mainPage-main-components-sidebar-label'>Email</div>
          {editing ? (
            <input
              className='admin-edit-input'
              value={draft.email}
              onChange={(e) => updateDraft({ email: e.target.value })}
            />
          ) : (
            data.email
          )}
        </div>
        <div className='mainPage-main-components-sidebar-infoLine'>
          <div className='mainPage-main-components-sidebar-label'>Account Claimed?</div>
          {data.claimed ? 'Yes' : 'No'}
        </div>
        <div className='mainPage-main-components-sidebar-infoLine'>
          <div className='mainPage-main-components-sidebar-label'>Email Verified?</div>
          {editing ? (
            <Checklist
              options={[{ key: 'verified', label: 'Verified' }]}
              selected={draft.verified ? ['verified'] : []}
              editing={true}
              onToggle={() => updateDraft({ verified: !draft.verified })}
            />
          ) : data.verified ? (
            'Yes'
          ) : (
            'No'
          )}
        </div>
        <div className='mainPage-main-components-sidebar-infoLine'>
          <div className='mainPage-main-components-sidebar-label'>Server Count</div>
          {data.guilds.length}
        </div>
        <div className='mainPage-main-components-sidebar-infoLine'>
          <div className='mainPage-main-components-sidebar-label'>Flags</div>
          <Checklist
            options={USER_FLAGS}
            selected={flagsToKeys(editing ? draft.flags : data.flags, USER_FLAGS)}
            editing={editing}
            onToggle={toggleFlag}
          />
        </div>
        {editing && (
          <div className='admin-edit-actions'>
            <button className='admin-edit-save' onClick={saveUser}>
              Save
            </button>
            <button className='admin-edit-cancel' onClick={cancelEditing}>
              Cancel
            </button>
          </div>
        )}
      </div>
      <div className='mainPage-main-components-main'>
        <div className='mainPage-main-components-wrapper'>
          {data.guilds && Array.isArray(data.guilds) && data.guilds.length > 0 ? (
            <>
              <Paginator header='Servers' tabs={['Name', 'Id']}>
                {data.guilds.map((guild, i) => (
                  <Member
                    key={i}
                    avatarHash={
                      guild.icon == null
                        ? DefaultAvatar
                        : `${window.ADMIN_ENV.BASE_ENDPOINT}/icons/` +
                          guild.id +
                          '/' +
                          guild.icon +
                          '.png'
                    }
                    username={guild.name}
                    discriminator={guild.id}
                    id={guild.id}
                    actuallyServer={true}
                  />
                ))}
              </Paginator>
            </>
          ) : (
            <></>
          )}
          {data.relationships &&
          Array.isArray(data.relationships) &&
          data.relationships.length > 0 ? (
            <>
              <Paginator header='Relationships' tabs={['Username', 'Discriminator', 'Status']}>
                {data.relationships.map((entry, i) => (
                  <Relationship
                    key={i}
                    avatarHash={
                      entry.user.avatar == null
                        ? DefaultAvatar
                        : `${window.ADMIN_ENV.BASE_ENDPOINT}/avatars/` +
                          entry.user.id +
                          '/' +
                          entry.user.avatar +
                          '.png'
                    }
                    username={entry.user.username}
                    discriminator={entry.user.discriminator}
                    id={entry.user.id}
                    type={toRelationshipType(entry.type)}
                  ></Relationship>
                ))}
              </Paginator>
            </>
          ) : (
            <></>
          )}
          {data.bots && Array.isArray(data.bots) && data.bots.length > 0 ? (
            <>
              <Paginator header='Bots' tabs={['Username', 'Id']}>
                {data.bots.map((bot, i) => (
                  <Member
                    key={i}
                    avatarHash={
                      bot.avatar == null
                        ? DefaultAvatar
                        : `${window.ADMIN_ENV.BASE_ENDPOINT}/avatars/` +
                          bot.id +
                          '/' +
                          bot.avatar +
                          '.png'
                    }
                    username={`${bot.username}#${bot.discriminator}`}
                    discriminator={bot.id}
                    id={bot.id}
                    bot={true}
                    actuallyServer={false}
                  />
                ))}
              </Paginator>
            </>
          ) : (
            <></>
          )}
        </div>
      </div>

      {confirmation != null && (
        <div id='overlay'>
          <Confirmation
            onYes={confirmation.onYes}
            onNo={closeConfirmation}
            summary={confirmation.summary}
          />
        </div>
      )}

      {inputPopup != null && (
        <div id='overlay'>
          <InputSingle
            summary={inputPopup.summary}
            fieldType={inputPopup.fieldType}
            field={inputPopup.field}
            onCancel={closeInputPopup}
            cancelName={inputPopup.cancelName}
            onComplete={inputPopup.onComplete}
            completeName={inputPopup.completeName}
          />
        </div>
      )}
    </>
  );
};

export default User;
