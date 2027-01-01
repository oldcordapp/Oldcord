import { useNavigate } from 'react-router-dom';

const STATUS_COLORS = {
  online: '#43b581',
  idle: '#faa61a',
  dnd: '#f04747',
  offline: '#747f8d',
  invisible: '#747f8d',
};

const Member = ({
  avatarHash,
  username,
  discriminator,
  id,
  actuallyServer = false,
  bot = false,
  status = null,
}) => {
  const navigate = useNavigate();
  const targetPath = `/${actuallyServer ? 'servers' : bot ? 'bots' : 'users'}?searchInput=${id}`;

  const handleRowClick = () => {
    navigate(targetPath);
  };

  return (
    <>
      <tr className='mainPage-main-components-infoCard-table-tr' onClick={handleRowClick}>
        <td className='mainPage-main-components-infoCard-table-td'>
          <div className='mainPage-main-components-infoCard-table-member'>
            <div
              className='mainPage-main-components-infoCard-table-member-avatar avatar'
              style={{ backgroundImage: `url('${avatarHash}')` }}
            >
              {status !== null && (
                <span
                  className='member-status-dot'
                  style={{ backgroundColor: STATUS_COLORS[status] ?? STATUS_COLORS.offline }}
                  title={status}
                ></span>
              )}
            </div>
            <div className='mainPage-main-components-infoCard-table-member-username'>
              {username}
            </div>
          </div>
        </td>
        {discriminator === null ? (
          <></>
        ) : (
          <>
            <td className='mainPage-main-components-infoCard-table-td'>
              <div className='mainPage-main-components-infoCard-table-discriminator'>
                {discriminator}
              </div>
            </td>
          </>
        )}
      </tr>
    </>
  );
};

export default Member;
