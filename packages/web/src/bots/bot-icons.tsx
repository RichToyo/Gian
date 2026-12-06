import {
  Activity, Bell, BookOpen, Bot, Brain, Briefcase, Bug, Calendar, CalendarClock, ChartBar, ChartLine,
  ClipboardList, Clock, Cloud, Code, Compass, Database, FileText, FlaskConical, Gauge, GitBranch,
  GitPullRequest, Globe, Hammer, Inbox, Languages, Library, Lightbulb, ListChecks, Mail, Megaphone,
  MessageSquare, Microscope, Newspaper, Notebook, Palette, Radar, Rocket, Server, Shield, ShieldCheck,
  Sparkles, Target, Telescope, Terminal, Users, Wallet, Wrench, type LucideIcon,
} from 'lucide-react';
import type { BotIcon } from '@gian/shared';

/** The Lucide glyph for each bot icon (`@gian/shared` BOT_ICONS). */
export const BOT_ICON_GLYPHS: Record<BotIcon, LucideIcon> = {
  bot: Bot, sparkles: Sparkles, brain: Brain, inbox: Inbox, mail: Mail, 'message-square': MessageSquare,
  megaphone: Megaphone, bell: Bell, 'git-branch': GitBranch, 'git-pull-request': GitPullRequest, code: Code,
  terminal: Terminal, bug: Bug, wrench: Wrench, hammer: Hammer, rocket: Rocket, shield: Shield,
  'shield-check': ShieldCheck, 'flask-conical': FlaskConical, microscope: Microscope, telescope: Telescope,
  'book-open': BookOpen, library: Library, notebook: Notebook, 'file-text': FileText, newspaper: Newspaper,
  calendar: Calendar, 'calendar-clock': CalendarClock, clock: Clock, 'list-checks': ListChecks,
  'clipboard-list': ClipboardList, 'chart-line': ChartLine, 'chart-bar': ChartBar, gauge: Gauge,
  activity: Activity, radar: Radar, database: Database, server: Server, cloud: Cloud, globe: Globe,
  compass: Compass, target: Target, briefcase: Briefcase, wallet: Wallet, users: Users, palette: Palette,
  lightbulb: Lightbulb, languages: Languages,
};
