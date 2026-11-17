import { useEffect, useState } from 'react';
import InfoCard from '@oldcord/frontend-shared/components/infoCard';
import { Text } from '@oldcord/frontend-shared/components/textComponent';

export default function () {
  const [copiedCode, setCopiedCode] = useState(null);
  const [invites, setInvites] = useState([]);
  const [inviteMaxCount, setInviteMaxCount] = useState(0);
  const [invitesLeft, setInvitesLeft] = useState(0);

  useEffect(() => {
    fetch(`${location.origin}/api/instance_invites`, {
      headers: {
        Authorization: localStorage.getItem('token')?.replace(/"/g, '') ?? '',
        Cookie: 'release_date=october_5_2017;',
      },
    })
      .then((response) => response.json())
      .then((data) => {
        if (data.code >= 400) {
          setInvites([]);
        } else {
          setInvites(data.invites || []);
          setInviteMaxCount(data.max_invites || 0);
          setInvitesLeft(data.invites.filter(x => x.used === false).length);
        }
      })
      .catch(() => {
        setInvites([]);
      });
  }, []);

  const handleCopyInviteLink = (inviteCode) => {
    const baseUrl = window.location.origin + window.location.pathname.substring(0, window.location.pathname.lastIndexOf('/'));
    const inviteUrl = `${baseUrl}/register?instance_invite=${inviteCode}`;

    navigator.clipboard.writeText(inviteUrl);
    setCopiedCode(inviteCode);
    setTimeout(() => setCopiedCode(null), 2000);
  };

  return (
    inviteMaxCount > 0 ? (
 <>
      <Text variant='h2'>Instance Invites</Text>
      <InfoCard title='Instance Invites'>
        <>
          This instance supports invites.
          <br />
          What is shown below is what you have left to give to others.
          <br />
          Please <b>be aware</b> that inviting people <b>that</b> break the rules <b>risks punishment being enforced upon yourself by the staff behind this instance.</b>
          <br />
          You are responsible for who you invite.
        </>
      </InfoCard>
      
      <div className='instance-invites-container'>
        <span
          style={{
            marginTop: '0px',
            marginBottom: '20px',
            color: '#868686',
            fontSize: '13px',
            display: 'flex',
            justifyContent: 'right'
          }}
        >
          You have {invitesLeft} invite(s) out of {inviteMaxCount} remaining.
        </span>

        <div className='instance-pencil-container' id="toTheRight">
          {invites.map((invite, index) => (
            <div 
              key={index} 
              className={`instance-pencil-box ${invite.used ? 'filled' : ''}`}
            ></div>
          ))}
        </div>

        <div className='instance-options-grid'>
          {invites.filter(x => x.used == false).map((invite) => (
            <div 
              key={invite.code} 
              className='instance-options-card' 
              style={{ '--date': `"${invite.date}"` }}
            >
              <div className='instance-card-content'>
                <h3 className='instance-card-title' style={{ '--number': `"#${invite.index}"` }}>
                  Invite
                </h3>

                <div className='instance-code-box-wrapper'>
                  <div className='instance-code-description' style={{ '--before-text': '"CODE"' }}>
                    <span className='instance-code-text'>{invite.code}</span>
                  </div>

                  <div className='instance-code-footer'>
                    <div className='instance-invite-meta-text' style={{ '--invite-generated': `"Issued ${invite.timestamp}"` }}></div>

                    <button
                      className={`instance-copy-btn ${copiedCode === invite.code ? 'copied' : ''}`}
                      onClick={() => handleCopyInviteLink(invite.code)}
                    >
                      {copiedCode === invite.code ? 'Copied Link!' : 'Copy Invite Link'}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
    </>
    ) : (
      <>
      <Text variant='h2'>Instance Invites</Text>
      <InfoCard title='Instance Invites'>
        <>
          This instance does not support invites.
          <br />
          We would ideally have the "Invites" button on the left removed but it's quite a hassle inserting logic there just to dynamically remove it. So just pretend you didn't see this.
        </>
      </InfoCard>
      </>
    )
   
  );
}