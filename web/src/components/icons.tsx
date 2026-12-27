import { useId, useState } from 'react'
import {
  Upload,
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  ArrowUp,
  ArrowUpDown,
  ArrowUpLeft,
  BookMarked,
  BookmarkPlus,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  ChevronsDownUp,
  ChevronsUpDown,
  Clock,
  Cloud,
  CloudUpload,
  Camera,
  Copy,
  CopyPlus,
  Contrast,
  Columns2,
  Code2,
  CornerDownRight,
  Crosshair,
  Database,
  Download,
  Ellipsis,
  ExternalLink,
  Eye,
  EyeOff,
  FileAudio,
  FileCode2,
  FilePlus2,
  FileText,
  FileVideo,
  Filter,
  Fingerprint,
  FoldHorizontal,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Gauge,
  Globe,
  GripVertical,
  HardDrive,
  Hash,
  Heading2,
  History,
  House,
  Image,
  Info,
  Keyboard,
  KeyRound,
  LayoutList,
  Library,
  Link2,
  List,
  Lock,
  LogOut,
  Maximize2,
  Menu,
  Minimize2,
  Monitor,
  Moon,
  Palette,
  PanelLeft,
  PanelLeftClose,
  PanelLeftOpen,
  Pause,
  Pencil,
  PictureInPicture2,
  Pin,
  Play,
  Plus,
  Printer,
  QrCode,
  Redo2,
  RefreshCw,
  Repeat,
  RotateCcw,
  RotateCw,
  Save,
  Search,
  Settings,
  Share2,
  Sheet,
  ShieldCheck,
  Slash,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  SquareCheckBig,
  Star,
  Sun,
  TableOfContents,
  Tag,
  TextQuote,
  Trash2,
  Undo2,
  UnfoldHorizontal,
  Unlink,
  User,
  Users,
  Volume1,
  Volume2,
  VolumeX,
  X,
  ZoomIn,
  ZoomOut,
  type LucideIcon,
  type LucideProps,
} from 'lucide-react'

// One icon set (lucide) everywhere, with app-wide defaults for size and stroke.
const wrap = (I: LucideIcon) =>
  function Icon(props: LucideProps) {
    return <I size={18} strokeWidth={1.75} aria-hidden {...props} />
  }

export type IconType = ReturnType<typeof wrap>

export const IconUpload = wrap(Upload)
export const IconDoc = wrap(FileText)
export const IconFolder = wrap(Folder)
export const IconFolderOpen = wrap(FolderOpen)
export const IconBook = wrap(BookMarked)
export const IconLibrary = wrap(Library)
export const IconHome = wrap(House)
export const IconSearch = wrap(Search)
export const IconTrash = wrap(Trash2)
export const IconPlus = wrap(Plus)
export const IconMore = wrap(Ellipsis)
export const IconChevron = wrap(ChevronRight)
export const IconChevronDown = wrap(ChevronDown)
export const IconChevronUp = wrap(ChevronUp)
export const IconMenu = wrap(Menu)
export const IconBack = wrap(ArrowLeft)
export const IconHistory = wrap(History)
export const IconList = wrap(TableOfContents)
export const IconLogout = wrap(LogOut)
export const IconShare = wrap(Share2)
export const IconLink = wrap(Link2)
export const IconUnlink = wrap(Unlink)
export const IconSettings = wrap(Settings)
export const IconLock = wrap(Lock)
export const IconKey = wrap(KeyRound)
export const IconDownload = wrap(Download)
export const IconEdit = wrap(Pencil)
export const IconCopy = wrap(Copy)
export const IconSave = wrap(Save)
export const IconCamera = wrap(Camera)
export const IconDocPlus = wrap(FilePlus2)
export const IconFolderPlus = wrap(FolderPlus)
export const IconUp = wrap(ArrowUp)
export const IconDown = wrap(ArrowDown)
export const IconIndent = wrap(CornerDownRight)
export const IconOutdent = wrap(ArrowUpLeft)
export const IconClock = wrap(Clock)
export const IconSparkles = wrap(Sparkles)
export const IconArchive = wrap(Archive)
export const IconRestore = wrap(RotateCcw)
export const IconDatabase = wrap(Database)
export const IconDisk = wrap(HardDrive)
export const IconCloud = wrap(Cloud)
export const IconCheck = wrap(Check)
export const IconClose = wrap(X)
export const IconEye = wrap(Eye)
export const IconGlobe = wrap(Globe)
export const IconInfo = wrap(Info)
export const IconRefresh = wrap(RefreshCw)
export const IconSidebar = wrap(PanelLeft)
export const IconSidebarClose = wrap(PanelLeftClose)
export const IconSidebarOpen = wrap(PanelLeftOpen)
export const IconTable = wrap(Sheet)
export const IconSun = wrap(Sun)
export const IconMoon = wrap(Moon)
export const IconMonitor = wrap(Monitor)
export const IconPalette = wrap(Palette)
export const IconBot = wrap(Bot)
export const IconChevronsUpDown = wrap(ChevronsUpDown)
export const IconExternal = wrap(ExternalLink)
export const IconEyeOff = wrap(EyeOff)
export const IconFileCode = wrap(FileCode2)
export const IconKeyboard = wrap(Keyboard)
export const IconForward = wrap(ArrowRight)
export const IconStar = wrap(Star)
export const IconCollapseAll = wrap(ChevronsDownUp)
export const IconLocate = wrap(Crosshair)
export const IconFolderInput = wrap(FolderInput)
export const IconCopyPlus = wrap(CopyPlus)
export const IconClipper = wrap(BookmarkPlus)
export const IconPin = wrap(Pin)
export const IconCards = wrap(LayoutList)
export const IconUndo2 = wrap(Undo2)
export const IconRedo2 = wrap(Redo2)
export const IconImage = wrap(Image)
export const IconCheckSquare = wrap(SquareCheckBig)
export const IconHeading2 = wrap(Heading2)
export const IconListBullet = wrap(List)
export const IconQuote = wrap(TextQuote)
export const IconSlash = wrap(Slash)
export const IconFullWidth = wrap(UnfoldHorizontal)
export const IconStandardWidth = wrap(FoldHorizontal)
export const IconZoomIn = wrap(ZoomIn)
export const IconZoomOut = wrap(ZoomOut)
export const IconMaximize = wrap(Maximize2)
export const IconMaximize2 = wrap(Maximize2)
export const IconMinimize = wrap(Minimize2)
export const IconMinimize2 = wrap(Minimize2)
export const IconRotateCw = wrap(RotateCw)
export const IconContrast = wrap(Contrast)
export const IconPrinter = wrap(Printer)
export const IconHash = wrap(Hash)
export const IconTag = wrap(Tag)
export const IconCode = wrap(Code2)
export const IconSplit = wrap(Columns2)
export const IconSwap = wrap(ArrowLeftRight)
export const IconFingerprint = wrap(Fingerprint)
export const IconShield = wrap(ShieldCheck)
export const IconSmartphone = wrap(Smartphone)
export const IconCloudUpload = wrap(CloudUpload)
export const IconGrip = wrap(GripVertical)
export const IconFileAudio = wrap(FileAudio)
export const IconFileVideo = wrap(FileVideo)
export const IconUser = wrap(User)
export const IconUsers = wrap(Users)
export const IconPlay = wrap(Play)
export const IconPause = wrap(Pause)
export const IconVolume1 = wrap(Volume1)
export const IconVolume2 = wrap(Volume2)
export const IconVolumeX = wrap(VolumeX)
export const IconPip = wrap(PictureInPicture2)
export const IconGauge = wrap(Gauge)
export const IconSpeed = wrap(Gauge)
export const IconQrCode = wrap(QrCode)
export const IconSliders = wrap(SlidersHorizontal)
export const IconFilter = wrap(Filter)
export const IconSort = wrap(ArrowUpDown)
export const IconRepeat = wrap(Repeat)

/** Circular user avatar: uploaded image, single emoji, or tinted initial badge. */
export function UserAvatar({
  user,
  size = 28,
  className,
}: {
  user?: { id?: string; user_id?: string; username?: string; display_name?: string; avatar?: string } | null
  size?: number
  className?: string
}) {
  const [failedSrc, setFailedSrc] = useState('')
  const raw = user?.avatar?.trim() ?? ''
  const isImage = raw.startsWith('/files/') || raw.startsWith('http://') || raw.startsWith('https://') || raw.startsWith('data:image/')
  const name = (user?.display_name || user?.username || 'U').trim()
  const seed = user?.id || user?.user_id || user?.username || name
  const glyph = (!isImage && raw) || Array.from(name)[0]?.toUpperCase() || 'U'
  const isInitial = isImage || !raw

  return (
    <span
      aria-hidden
      className={
        'inline-grid shrink-0 place-items-center overflow-hidden rounded-full leading-none font-semibold select-none ' +
        'bg-[color-mix(in_oklab,var(--tone)_15%,transparent)] text-(--tone) shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--tone)_18%,transparent)] ' +
        (className ?? '')
      }
      style={
        {
          '--tone': `var(--tone-${repoTone(seed)})`,
          width: size,
          height: size,
          fontSize: Math.max(10, Math.round(size * (isInitial ? 0.46 : 0.56))),
        } as React.CSSProperties
      }
    >
      {isImage && failedSrc !== raw ? (
        <img className="block size-full object-cover" src={raw} alt="" onError={() => setFailedSrc(raw)} />
      ) : (
        glyph
      )}
    </span>
  )
}

/** Brand mark: Cairn — isometric stepped stone & page monument crowned with a beacon capstone. */
export function Logo({ size = 26, className }: { size?: number; className?: string }) {
  const id = useId()
  const bgId = `${id}-bg`
  const rimId = `${id}-rim`
  return (
    <svg className={'shrink-0 ' + (className ?? '')} width={size} height={size} viewBox="0 0 64 64" aria-hidden>
      <defs>
        <linearGradient id={bgId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#393731" />
          <stop offset="100%" stopColor="#24221E" />
        </linearGradient>
        <linearGradient id={rimId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#FAF8F3" stopOpacity="0.26" />
          <stop offset="100%" stopColor="#FAF8F3" stopOpacity="0.12" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="14.5" fill={`url(#${bgId})`} />
      <rect x="0.75" y="0.75" width="62.5" height="62.5" rx="13.75" fill="none" stroke={`url(#${rimId})`} strokeWidth="1.5" />
      <path d="M12.8 41.5L32 49.5V54.3L12.8 46.3Z" fill="#CFC9BC" />
      <path d="M32 49.5L51.2 41.5V46.3L32 54.3Z" fill="#9E988C" />
      <path d="M21.1 38.04L32 42.6L42.9 38.04L51.2 41.5L32 49.5L12.8 41.5Z" fill="#EBE6DD" />
      <path d="M18.2 30.2L32 36V40.6L18.2 34.8Z" fill="#DDD7CA" />
      <path d="M32 36L45.8 30.2V34.8L32 40.6Z" fill="#ABA598" />
      <path d="M32 24.4L45.8 30.2L32 36L18.2 30.2Z" fill="#F6F3EC" />
      <path d="M32 9.7L32 22.8L22.5 18.8Z" fill="#FFFFFF" />
      <path d="M32 9.7L41.5 18.8L32 22.8Z" fill="#D8D2C5" />
    </svg>
  )
}

/** Stable accent tone (0–5) for a repo, so each knowledge base gets its own colour. */
export function repoTone(id: string) {
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0
  return h % 6
}

const reIconValue = /^([a-z0-9]+(?:-[a-z0-9]+)*):([a-z0-9]+(?:-[a-z0-9]+)*)$/

/** URL of a library icon ("lucide:book" → /icons/lucide/book.svg), or null for other values. */
export function iconSrc(value: string) {
  const m = reIconValue.exec(value)
  return m ? `/icons/${m[1]}/${m[2]}.svg` : null
}

/** Custom node icon (emoji, `lucide:name`, or `/files/...` image), falling back to Doc/Table icon. */
export function NodeIcon({
  icon,
  type = 'doc',
  size = 15,
  className,
}: {
  icon?: string | null
  type?: string
  size?: number
  className?: string
}) {
  const [failed, setFailed] = useState('')
  const raw = icon?.trim() ?? ''
  if (raw) {
    if (raw.startsWith('/files/') && failed !== raw) {
      return (
        <img
          src={raw}
          alt=""
          width={size}
          height={size}
          className={'inline-block shrink-0 rounded-[3px] object-cover ' + (className ?? '')}
          style={{ width: size, height: size }}
          onError={() => setFailed(raw)}
        />
      )
    }
    const src = iconSrc(raw)
    if (src) {
      return (
        <span
          aria-hidden
          className={'inline-block shrink-0 bg-current [mask:var(--icon)_center/contain_no-repeat] ' + (className ?? '')}
          style={{ '--icon': `url("${src}")`, width: size, height: size } as React.CSSProperties}
        />
      )
    }
    if (!raw.startsWith('/files/')) {
      return (
        <span
          aria-hidden
          className={'inline-grid shrink-0 place-items-center leading-none select-none ' + (className ?? '')}
          style={{ width: size, height: size, fontSize: Math.round(size * 0.95) }}
        >
          {raw}
        </span>
      )
    }
  }
  const Fallback = type === 'table' ? IconTable : IconDoc
  return <Fallback width={size} height={size} className={className} />
}

/** Repo badge: uploaded image, library icon, emoji, or the initial on a tinted tile. */
export function RepoMark({ repo, size = 20, className }: { repo: { id: string; name: string; icon?: string }; size?: number; className?: string }) {
  const [failedImage, setFailedImage] = useState('')
  const icon = repo.icon?.trim() ?? ''
  const isImage = icon.startsWith('/files/')
  const src = isImage ? null : iconSrc(icon)
  const glyph = (!isImage && !src && icon) || Array.from(repo.name.trim())[0]?.toUpperCase() || '库'
  const isInitial = !isImage && !src && !icon
  return (
    <span
      className={
        'inline-grid shrink-0 place-items-center overflow-hidden leading-none font-semibold select-none ' +
        'bg-[color-mix(in_oklab,var(--tone)_14%,transparent)] text-(--tone) shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--tone)_16%,transparent)] ' +
        (className ?? '')
      }
      style={
        {
          '--tone': `var(--tone-${repoTone(repo.id)})`,
          width: size,
          height: size,
          borderRadius: Math.round(size * 0.28),
          fontSize: Math.round(size * (isInitial ? 0.52 : 0.62)),
        } as React.CSSProperties
      }
      aria-hidden
    >
      {isImage && failedImage !== icon ? (
        <img className="block size-full object-cover" src={icon} alt="" onError={() => setFailedImage(icon)} />
      ) : src ? (
        <span className="block size-[62%] bg-current [mask:var(--icon)_center/contain_no-repeat]" style={{ '--icon': `url("${src}")` } as React.CSSProperties} />
      ) : (
        glyph
      )}
    </span>
  )
}
