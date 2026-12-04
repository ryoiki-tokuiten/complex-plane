/** @jsxImportSource preact */
import {
    ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Check, ChevronDown, ChevronRight,
    Crosshair, Download, Grip, HelpCircle, Image, Maximize2, Minimize2, Minus,
    MoreHorizontal, Palette, PanelLeftClose, PanelLeftOpen, Pause, Play, Plus,
    RotateCcw, SlidersHorizontal, Trash2, X
} from 'lucide-preact';

const ICONS = {
    'arrow-down': ArrowDown,
    'arrow-left': ArrowLeft,
    'arrow-right': ArrowRight,
    'arrow-up': ArrowUp,
    check: Check,
    'chevron-down': ChevronDown,
    'chevron-right': ChevronRight,
    crosshair: Crosshair,
    download: Download,
    grip: Grip,
    'help-circle': HelpCircle,
    image: Image,
    'maximize-2': Maximize2,
    'minimize-2': Minimize2,
    minus: Minus,
    'more-horizontal': MoreHorizontal,
    palette: Palette,
    'panel-left-close': PanelLeftClose,
    'panel-left-open': PanelLeftOpen,
    pause: Pause,
    play: Play,
    plus: Plus,
    'rotate-ccw': RotateCcw,
    sliders: SlidersHorizontal,
    trash: Trash2,
    x: X
};

export function Icon({ name, size = 16, strokeWidth = 1.5, ...props }) {
    const Component = ICONS[name];
    if (!Component) throw new Error(`Unknown icon: ${name}`);
    return <Component size={size} strokeWidth={strokeWidth} aria-hidden="true" {...props} />;
}
