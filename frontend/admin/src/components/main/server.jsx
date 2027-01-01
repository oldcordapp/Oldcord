import { useEffect, useRef, useState } from 'react';

import DefaultAvatar from '../../assets/default-avatar.png';
import Ic_dots from '../../assets/ic_dots.svg?react';
import Confirmation from '../modals/confirmation';
import InputSingle from '../modals/inputsingle';
import Channel from './channel';
import Checklist, { GUILD_FEATURES } from './checklist';
import Dropdown from './dropdown';
import Member from './member';
import Paginator from './paginator';
import Role from './role';

const Server = ({ data }) => {
  const [confirmation, setConfirmation] = useState(null);
  const [inputPopup, setInputPopup] = useState(null);
  const [popoutContextMenu, setPopoutContextMenu] = useState(null);
  const closeConfirmation = () => setConfirmation(null);
  const closeInputPopup = () => setInputPopup(null);
  const dropdownRef = useRef(null);

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(null);

  const startEditing = () => {
    setDraft({
      name: data.name,
      features: Array.isArray(data.features) ? [...data.features] : [],
    });
    setEditing(true);
  };

  const cancelEditing = () => {
    setDraft(null);
    setEditing(false);
  };

  const updateDraft = (changes) => setDraft((prev) => ({ ...prev, ...changes }));

  const toggleFeature = (key) =>
    setDraft((prev) => ({
      ...prev,
      features: prev.features.includes(key)
        ? prev.features.filter((feature) => feature !== key)
        : [...prev.features, key],
    }));

  const saveGuild = () => {
    fetch(`${window.ADMIN_ENV.API_ENDPOINT}/admin/guilds/${data.id}`, {
      headers: {
        Authorization: localStorage.getItem('token').replace(/"/g, ''),
        'Content-Type': 'application/json',
        Cookie: 'release_date=october_5_2017;',
      },
      method: 'PATCH',
      body: JSON.stringify({
        name: draft.name,
        features: draft.features,
      }),
    })
      .then(() => {
        location.reload();
      })
      .catch((error) => {
        console.log('failed to save guild ' + error);
      });
  };

  const clearIcon = () => {
    fetch(`${window.ADMIN_ENV.API_ENDPOINT}/guilds/${data.id}`, {
      headers: {
        Authorization: localStorage.getItem('token').replace(/"/g, ''),
        'Content-Type': 'application/json',
        Cookie: 'release_date=october_5_2017;',
      },
      method: 'PATCH',
      body: JSON.stringify({
        icon: null,
        name: data.name,
      }),
    })
      .then((response) => {
        return response.json();
      })
      .then((data) => {
        if (data.code > 400) {
          console.log('failed to clear guild icon: ' + data);
        }

        location.reload();
      })
      .catch((error) => {
        console.log('failed to clear guild icon: ' + error);
      }); //to-do have like an error like thing which shows underneath the actual modal itself somewhere

    closeConfirmation();
  };

  const deleteGuild = () => {
    fetch(`${window.ADMIN_ENV.API_ENDPOINT}/admin/guilds/${data.id}`, {
      headers: {
        Authorization: localStorage.getItem('token').replace(/"/g, ''),
        'Content-Type': 'application/json',
        Cookie: 'release_date=october_5_2017;',
      },
      method: 'DELETE',
    })
      .then(() => {
        location.reload();
      })
      .catch((error) => {
        console.log('failed to delete guild ' + error);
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
      name: 'Clear Icon',
      not_implemented_yet: !data.icon,
      action: () =>
        setConfirmation({
          summary: `Are you sure you want to clear the server "${data.name}"'s icon?`,
          onYes: clearIcon,
        }),
    },
    {
      name: 'Delete',
      not_implemented_yet: false,
      action: () => {
        setInputPopup({
          summary: `Are you sure you want to delete the server "${data.name}"?`,
          fieldType: 'text',
          field: `Internal Reason`,
          showFieldSpan: false,
          cancelName: `No`,
          onComplete: (internal_reason) => {
            deleteGuild();
          },
          completeName: `Yes`,
        });
      },
    },
    {
      name: 'Transfer Ownership',
      not_implemented_yet: true,
      action: () => {
        setInputPopup({
          summary: `Transfer ownership of the server "${data.name}"?`,
          fieldType: 'text',
          field: `User ID`,
          cancelName: `Cancel`,
          onComplete: () => {},
          completeName: `Transfer`,
        });
      },
    },
    {
      name: 'Add Member',
      not_implemented_yet: true,
      action: () => {
        console.log('Add Member clicked');
      },
    },
  ];

  const toChannelType = (type) => {
    const map = {
      0: 'Text',
      2: 'Voice',
      4: 'Category',
    };

    return map[type] ?? 'Text';
  };

  const presenceMap = {};
  (data.presences ?? []).forEach((presence) => {
    const presenceUserId = presence.user?.id ?? presence.user_id;
    if (presenceUserId) presenceMap[presenceUserId] = presence.status;
  });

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
              backgroundImage: `url('${data.icon == null ? DefaultAvatar : `${window.ADMIN_ENV.BASE_ENDPOINT}/icons/` + data.id + '/' + data.icon + '.png'}`,
            }}
          ></div>
        </div>
        <div className='mainPage-main-components-sidebar-text'>
          {editing ? (
            <input
              className='admin-edit-input'
              value={draft.name}
              onChange={(e) => updateDraft({ name: e.target.value })}
            />
          ) : (
            data.name
          )}
        </div>
        <div className='mainPage-main-components-sidebar-separator'></div>
        <div className='mainPage-main-components-sidebar-infoLine'>
          <div className='mainPage-main-components-sidebar-label'>Server ID</div>
          {data.id}
        </div>
        <div className='mainPage-main-components-sidebar-infoLine'>
          <div className='mainPage-main-components-sidebar-label'>Server Since</div>
          {new Date(data.creation_date).toLocaleDateString('en-US', {
            year: 'numeric',
            month: 'long',
            day: 'numeric',
          })}
        </div>
        <div className='mainPage-main-components-sidebar-infoLine'>
          <div className='mainPage-main-components-sidebar-label'>Member Count</div>
          {data.members.length}
        </div>
        <div className='mainPage-main-components-sidebar-infoLine'>
          <div className='mainPage-main-components-sidebar-label'>Invite Splash</div>
          {data.splash_hash ?? 'NONE'}
        </div>
        <div className='mainPage-main-components-sidebar-infoLine'>
          <div className='mainPage-main-components-sidebar-label'>Owner</div>
          <a href={`/admin/users?searchInput=${data.owner_id}`}>
            {data.owner.username}#{data.owner.discriminator}
          </a>
        </div>
        <div className='mainPage-main-components-sidebar-infoLine'>
          <div className='mainPage-main-components-sidebar-label'>Application Id</div>
          {data.application_id ?? 'NONE'}
        </div>
        <div className='mainPage-main-components-sidebar-infoLine'>
          <div className='mainPage-main-components-sidebar-label'>Server Era</div>
          {'Up to ' + data.region ?? 'Everything'}
        </div>
        <div className='mainPage-main-components-sidebar-infoLine'>
          <div className='mainPage-main-components-sidebar-label'>Verification Level</div>
          {data.verification_level === 3
            ? 'HIGH'
            : ((data.verification_level === 2 ? 'MEDIUM' : 'LOW') ?? 'NONE')}
        </div>
        <div className='mainPage-main-components-sidebar-infoLine' style={{
          overflow: 'scroll'
        }}>
          <div className='mainPage-main-components-sidebar-label'>Features</div>
          <Checklist
            options={GUILD_FEATURES}
            selected={editing ? draft.features : (data.features ?? [])}
            editing={editing}
            onToggle={toggleFeature}
          />
        </div>
        <div className='mainPage-main-components-sidebar-infoLine'>
          <div className='mainPage-main-components-sidebar-label'>
            Default Message Notifications
          </div>
          {data.default_message_notifications === 1 ? 'Only Mentions' : 'All Messages'}
        </div>
        {editing && (
          <div className='admin-edit-actions'>
            <button className='admin-edit-save' onClick={saveGuild}>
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
          {data.members.length > 0 ? (
            <>
              <Paginator header='Members' tabs={['Username', 'Id']}>
                {data.members.map((member, i) => (
                  <Member
                    key={i}
                    avatarHash={
                      member.user.avatar == null
                        ? DefaultAvatar
                        : `${window.ADMIN_ENV.BASE_ENDPOINT}/avatars/` +
                          member.user.id +
                          '/' +
                          member.user.avatar +
                          '.png'
                    }
                    username={`${member.user.username}#${member.user.discriminator}`}
                    discriminator={member.user.id}
                    id={member.user.id}
                    status={presenceMap[member.user.id] ?? 'offline'}
                    actuallyServer={false}
                  />
                ))}
              </Paginator>
            </>
          ) : (
            <></>
          )}
          {data.channels.length > 0 ? (
            <>
              <Paginator header='Channels' tabs={['Name', 'ID', 'Type', 'Position']}>
                {data.channels.map((channel, i) => (
                  <Channel
                    key={i}
                    name={channel.name}
                    id={channel.id}
                    type={toChannelType(channel.type)}
                    position={channel.position}
                  ></Channel>
                ))}
              </Paginator>
            </>
          ) : (
            <></>
          )}
          {data.roles.length > 0 ? (
            <>
              <Paginator
                header='Roles'
                tabs={['Name', 'ID', 'Permissions', 'Position', 'Color', 'Hoist', 'Mentionable']}
              >
                {data.roles.map((role, i) => (
                  <Role
                    key={i}
                    name={role.name}
                    id={role.id}
                    permissions={role.permissions}
                    position={role.position}
                    color={role.color}
                    hoist={role.hoist}
                    mentionable={role}
                  ></Role>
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

export default Server;
