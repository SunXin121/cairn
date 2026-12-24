import { useId, useState } from 'react'
import {
  Upload,
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpLeft,
  BookMarked,
  BookmarkPlus,
  Bot,
  Check,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Clock,
  Cloud,
  Camera,
  Copy,
  CopyPlus,
  CornerDownRight,
  Crosshair,
  Database,
  Download,
  Ellipsis,
  ExternalLink,
  Eye,
  EyeOff,
  FileCode2,
  FilePlus2,
  FileText,
  FoldHorizontal,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Globe,
  HardDrive,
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
  Menu,
  Monitor,
  Moon,
  Palette,
  PanelLeft,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  Plus,
  Redo2,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Settings,
  Share2,
  Sheet,
  Slash,
  Sparkles,
  SquareCheckBig,
  Star,
  Sun,
  TableOfContents,
  TextQuote,
  Trash2,
  Undo2,
  UnfoldHorizontal,
  Unlink,
  X,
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

/** Brand mark: Cairn — three balanced warm stone pebbles on a Notion ivory tile. */
export function Logo({ size = 26, className }: { size?: number; className?: string }) {
  const gradId = useId()
  return (
    <svg className={'shrink-0 ' + (className ?? '')} width={size} height={size} viewBox="0 0 64 64" aria-hidden>
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#F7F6F3" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="14" fill={`url(#${gradId})`} />
      <rect x="0.5" y="0.5" width="63" height="63" rx="13.5" fill="none" stroke="#37352F" strokeOpacity="0.16" strokeWidth="1" />
      <rect x="25.5" y="15" width="14.5" height="9.5" rx="4.75" fill="#9B9A97" />
      <rect x="19" y="27.5" width="24.5" height="9.5" rx="4.75" fill="#64625D" />
      <rect x="15" y="40" width="34" height="9.5" rx="4.75" fill="#37352F" />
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

/** URL of a library icon ("tabler:book" → /icons/tabler/book.svg), or null for other values. */
export function iconSrc(value: string) {
  const m = reIconValue.exec(value)
  return m ? `/icons/${m[1]}/${m[2]}.svg` : null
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
