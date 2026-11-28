use std::cell::Cell;

use ratatui::{
    Frame,
    layout::Rect,
    style::{Color, Modifier, Style},
    text::Text,
    widgets::{Block, Borders, Clear, Paragraph, Wrap},
};

use crate::app::event::ToastKind;
use crate::app::{App, InputMode};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Visibility {
    Queued,
    Deferred,
    Shown,
}

#[derive(Debug, Clone)]
pub struct Toast {
    pub kind: ToastKind,
    pub message: String,
    pub ticks_remaining: u8,
    // Rendering records this per toast without needing mutable access to App.
    visibility: Cell<Visibility>,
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
            visibility: Cell::new(Visibility::Queued),
        }
    }

    pub(crate) fn defer(&self) {
        if self.visibility.get() == Visibility::Queued
            && matches!(self.kind, ToastKind::Warning | ToastKind::Error)
        {
            self.visibility.set(Visibility::Deferred);
        }
    }

    pub(crate) fn is_deferred(&self) -> bool {
        self.visibility.get() == Visibility::Deferred
    }

    pub(crate) fn was_shown(&self) -> bool {
        self.visibility.get() == Visibility::Shown
    }
}

const TOAST_WIDTH: u16 = 60;
const TOAST_MIN_HEIGHT: u16 = 3;

pub fn draw(f: &mut Frame, app: &App) {
    if app.input_mode == InputMode::ProdConfirm {
        for toast in &app.toasts {
            toast.defer();
        }
        return;
    }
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
        toast.visibility.set(Visibility::Shown);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::{InputMode, View, event::AppEvent, prod_confirm::PendingProdAction};
    use crate::managed::ops::{self, ProdAction};
    use crate::undo::UndoId;
    use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
    use ratatui::{Terminal, backend::TestBackend};

    fn render(app: &App) -> String {
        let mut terminal = Terminal::new(TestBackend::new(72, 24)).unwrap();
        terminal.draw(|f| crate::app::draw::draw(f, app)).unwrap();
        terminal
            .backend()
            .buffer()
            .content
            .iter()
            .map(|cell| cell.symbol())
            .collect()
    }

    #[tokio::test]
    async fn cancelling_production_confirmation_preserves_the_deferred_error() {
        for filler in [ToastKind::Info, ToastKind::Warning] {
            let mut app = App::for_test(Vec::new(), View::Managed);
            app.input_mode = InputMode::ProdConfirm;
            app.prod_confirm.pending =
                Some(PendingProdAction::Managed(ProdAction::Undo(UndoId::new())));
            ops::apply_delete_object_result(
                &mut app,
                "sandbox".into(),
                "widget".into(),
                0,
                UndoId::new(),
                Err("AIC API error: 502 Bad Gateway".into()),
            );
            for i in 1..=4 {
                for _ in 0..7 {
                    app.handle_event(AppEvent::Tick).await.unwrap();
                }
                app.handle_event(AppEvent::Toast(filler, format!("fixture notice {i}")))
                    .await
                    .unwrap();
            }
            let initial_error = app.toasts.back().unwrap();
            assert_eq!(initial_error.ticks_remaining, 30);
            let filler_lifetime = app.toasts.front().unwrap().ticks_remaining;

            app.handle_event(AppEvent::Key(KeyEvent::new(
                KeyCode::Esc,
                KeyModifiers::NONE,
            )))
            .await
            .unwrap();
            assert_eq!(app.input_mode, InputMode::Normal);
            assert!(app.prod_confirm.pending.is_none());
            assert_eq!(app.toasts.len(), 5);
            let messages: Vec<_> = app
                .toasts
                .iter()
                .map(|toast| toast.message.as_str())
                .collect();
            assert!(messages[4].contains("502 Bad Gateway"), "{messages:?}");
            if matches!(filler, ToastKind::Info) {
                assert_eq!(messages[0], "Prod write cancelled");
                assert!(!messages.contains(&"fixture notice 1"), "{messages:?}");
            } else {
                assert_eq!(messages[0], "fixture notice 4");
                assert!(messages.contains(&"fixture notice 1"), "{messages:?}");
            }

            for _ in 0..=filler_lifetime {
                app.handle_event(AppEvent::Tick).await.unwrap();
            }
            let drawn = render(&app);
            assert!(drawn.contains("Managed delete failed"), "{drawn}");
        }
    }

    #[tokio::test]
    async fn shown_warnings_make_room_for_managed_create_success_and_undo() {
        for mode in [InputMode::Normal, InputMode::EnvPicker] {
            let mut app = App::for_test(Vec::new(), View::Managed);
            app.input_mode = mode;
            for i in 1..=5 {
                let message = format!("fixture warning {i}");
                app.handle_event(AppEvent::Toast(ToastKind::Warning, message.clone()))
                    .await
                    .unwrap();
                assert!(render(&app).contains(&message));
                app.handle_event(AppEvent::Tick).await.unwrap();
            }

            app.handle_event(AppEvent::Managed(
                crate::managed::screen::Event::CreateResult {
                    tenant: "sandbox".into(),
                    name: "fixture_widget".into(),
                    undo_id: UndoId::new(),
                    result: Ok(serde_json::json!({"objects": [{"name": "fixture_widget"}]})),
                },
            ))
            .await
            .unwrap();
            assert!(app.managed.data.contains_key("sandbox"));
            let drawn = render(&app);
            assert!(
                drawn.contains("Created managed object fixture_widget"),
                "{drawn}"
            );
            assert!(drawn.contains("Press ^Z to undo."), "{drawn}");
            assert_eq!(app.toasts.len(), 5);
            assert_eq!(app.toasts.back().unwrap().message, "fixture warning 2");
        }
    }

    #[tokio::test]
    async fn rendering_releases_only_the_deferred_warnings_that_fit() {
        let mut app = App::for_test(Vec::new(), View::Managed);
        for i in 1..=5 {
            // The first warning was already queued when the modal opened.
            if i == 2 {
                app.input_mode = InputMode::ProdConfirm;
                app.prod_confirm.pending =
                    Some(PendingProdAction::Managed(ProdAction::Undo(UndoId::new())));
                assert!(render(&app).contains("PRODUCTION WRITE"));
            }
            app.handle_event(AppEvent::Toast(
                ToastKind::Warning,
                format!("fixture warning {i}"),
            ))
            .await
            .unwrap();
        }
        app.handle_event(AppEvent::Key(KeyEvent::new(
            KeyCode::Esc,
            KeyModifiers::NONE,
        )))
        .await
        .unwrap();
        let drawn = render(&app);
        assert!(drawn.contains("fixture warning 3"), "{drawn}");
        assert!(!drawn.contains("fixture warning 2"), "{drawn}");

        app.handle_event(AppEvent::Toast(ToastKind::Info, "fixture info".into()))
            .await
            .unwrap();
        let messages: Vec<_> = app
            .toasts
            .iter()
            .map(|toast| toast.message.as_str())
            .collect();
        assert_eq!(
            messages,
            [
                "fixture info",
                "fixture warning 5",
                "fixture warning 4",
                "fixture warning 2",
                "fixture warning 1",
            ]
        );
    }
}
