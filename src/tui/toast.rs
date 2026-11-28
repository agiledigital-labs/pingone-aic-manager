use ratatui::{
    Frame,
    layout::Rect,
    style::{Color, Modifier, Style},
    text::Text,
    widgets::{Block, Borders, Clear, Paragraph, Wrap},
};

use crate::app::App;
use crate::app::event::ToastKind;

#[derive(Debug, Clone)]
pub struct Toast {
    pub kind: ToastKind,
    pub message: String,
    pub ticks_remaining: u8,
}

impl Toast {
    pub fn new(kind: ToastKind, message: String) -> Self {
        // Error toasts stick around longer — they're usually the diagnostic.
        let ticks = match kind {
            ToastKind::Error => 30,
            ToastKind::Warning => 16,
            _ => 8,
        };
        Self {
            kind,
            message,
            ticks_remaining: ticks,
        }
    }
}

const TOAST_WIDTH: u16 = 60;
const TOAST_MIN_HEIGHT: u16 = 3;

pub fn draw(f: &mut Frame, app: &App) {
    if app.toasts.is_empty() {
        return;
    }
    let area = f.area();
    let width = TOAST_WIDTH.min(area.width.saturating_sub(1));
    if width < 3 {
        return;
    }
    let max_visible = 3usize;
    // Stack toasts from the bottom-right upward, newest (front of the queue)
    // pinned to the bottom. A one-cell margin on the right and bottom keeps
    // them off the very edge.
    let mut next_bottom = area.bottom().saturating_sub(1);

    for (index, toast) in app.toasts.iter().take(max_visible).enumerate() {
        let (border_color, icon) = match toast.kind {
            ToastKind::Info => (Color::Cyan, "ℹ"),
            ToastKind::Success => (Color::Green, "✓"),
            ToastKind::Warning => (Color::Yellow, "⚠"),
            ToastKind::Error => (Color::Red, "✗"),
        };
        let body = format!("{icon} {}", toast.message);
        let style = Style::default()
            .fg(border_color)
            .add_modifier(Modifier::BOLD);
        let para = Paragraph::new(Text::styled(body, style)).wrap(Wrap { trim: false });
        // Use Ratatui's unstable line-count API so measurement and rendering
        // share the same wrapper. The long repair hint renderer test guards
        // this on dependency updates.
        let needed = para.line_count(width - 2).saturating_add(2);
        let available = next_bottom.saturating_sub(area.y);

        // Give the newest message the available height. Older messages only
        // appear if they fit above it.
        if available < TOAST_MIN_HEIGHT || (index > 0 && needed > usize::from(available)) {
            break;
        }
        let height = needed.min(usize::from(available)) as u16;
        let y = next_bottom - height;
        let x = area.x + area.width - width - 1;
        let rect = Rect {
            x,
            y,
            width,
            height,
        };
        next_bottom = y.saturating_sub(1);

        f.render_widget(Clear, rect);
        let block = Block::default()
            .borders(Borders::ALL)
            .border_style(Style::default().fg(border_color));
        f.render_widget(para.block(block), rect);
    }
}
