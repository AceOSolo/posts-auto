import { AccountAvatar as Avatar } from '../../../../components/account-avatar.tsx';
import styles from './comptes.module.css';

export function AccountAvatar({ name, src, kind }: { name: string; src: string | null; kind: 'profile' | 'page' }) {
  return <Avatar name={name} src={src} size={64} className={`${styles.avatar} ${kind === 'page' ? styles.avatarPage : ''}`} />;
}
