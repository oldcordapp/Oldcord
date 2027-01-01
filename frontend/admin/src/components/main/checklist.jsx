export const USER_FLAGS = [
  { key: 'STAFF', label: 'Oldcord Staff', bit: 1 << 0 },
  { key: 'PARTNER', label: 'Partnered Server Owner', bit: 1 << 1 },
  { key: 'HYPESQUAD', label: 'HypeSquad Events', bit: 1 << 2 },
  { key: 'BUG_HUNTER_LEVEL_1', label: 'Bug Hunter', bit: 1 << 3 },
  { key: 'BUG_HUNTER_LEVEL_2', label: 'Bug Hunter Level 2', bit: 1 << 14 },
  { key: 'HOUSE_BRAVERY', label: 'HypeSquad Bravery', bit: 1 << 6 },
  { key: 'HOUSE_BRILLIANCE', label: 'HypeSquad Brilliance', bit: 1 << 7 },
  { key: 'HOUSE_BALANCE', label: 'HypeSquad Balance', bit: 1 << 8 },
];

export const GUILD_FEATURES = [
  { key: 'INVITE_SPLASH', label: 'Invite Splash' },
  { key: 'VIP_REGIONS', label: 'VIP Regions' },
  { key: 'VANITY_URL', label: 'Vanity URL' },
  { key: 'VERIFIED', label: 'Verified' },
  { key: 'PARTNERED', label: 'Partnered' },
  { key: 'ANIMATED_ICON', label: 'Animated Icon' },
  { key: 'BANNER', label: 'Banner' },
];

export const flagsToKeys = (flags, options) =>
  options.filter((option) => ((flags ?? 0) & option.bit) !== 0).map((option) => option.key);

export const keysToFlags = (keys, options) =>
  options.reduce((total, option) => (keys.includes(option.key) ? total | option.bit : total), 0);

const Checklist = ({ options, selected, editing, onToggle }) => {
  const isOn = (key) => selected.includes(key);
  const shown = editing ? options : options.filter((option) => isOn(option.key));

  if (shown.length === 0) {
    return <span className='admin-checklist-empty'>NONE</span>;
  }

  return (
    <div className='admin-checklist'>
      {shown.map((option) => (
        <label key={option.key} className={'admin-checklist-item' + (editing ? ' editable' : '')}>
          <input
            type='checkbox'
            className='admin-checklist-input'
            checked={isOn(option.key)}
            disabled={!editing}
            onChange={() => onToggle(option.key)}
          />
          <span className={`admin-checklist-box ${editing ? '' : 'admin-checklist-box-unclickable'}`} />
          <span className='admin-checklist-label'>{option.label}</span>
        </label>
      ))}
    </div>
  );
};

export default Checklist;
