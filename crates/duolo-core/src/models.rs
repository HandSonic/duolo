//! The models an agent offers, as it lists them (docs/design/task-models.md).

use serde::{Deserialize, Serialize};

/// One model an agent offers.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    /// What the agent takes to pick it.
    pub id: String,
    /// The agent's name for it; empty when it gives none.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    /// The full id behind `id` when the agent says it (Claude's `opus`): what its session records name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved: Option<String>,
    /// The one the agent uses when none is chosen.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub default: bool,
    /// A known id that the agent omits from its interactive picker.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub hidden: bool,
    /// Reasoning levels in the order advertised by this model. An empty list offers no selector.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub efforts: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<String>,
}

impl ModelInfo {
    pub fn new(id: impl Into<String>) -> Self {
        Self { id: id.into(), ..Self::default() }
    }
}

/// Marks `model` (an id, or the full one behind it) as the one used when none is chosen, at `effort` when it is set.
/// One the agent doesn't list is the user's own (a gateway's): added as hidden, to be named but not suggested. An
/// empty list stays empty: nothing is known of what the agent offers.
pub fn set_default(models: &mut Vec<ModelInfo>, model: &str, effort: Option<&str>) {
    if models.is_empty() {
        return;
    }
    let listed = models.iter().position(|m| m.id == model);
    let at = listed.or_else(|| models.iter().position(|m| m.resolved.as_deref() == Some(model))).unwrap_or_else(|| {
        models.push(ModelInfo { hidden: true, ..ModelInfo::new(model) });
        models.len() - 1
    });
    for (i, m) in models.iter_mut().enumerate() {
        m.default = i == at;
    }
    if let Some(effort) = effort {
        models[at].default_effort = Some(effort.to_string());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_configured_model_is_the_only_default() {
        let recommended = ModelInfo { default: true, default_effort: Some("low".into()), ..ModelInfo::new("a") };
        let alias = ModelInfo { resolved: Some("vendor-b-1".into()), ..ModelInfo::new("b") };
        let mut models = vec![recommended, alias];
        let default = |models: &[ModelInfo]| {
            let marked: Vec<_> = models.iter().filter(|m| m.default).cloned().collect();
            assert_eq!(marked.len(), 1);
            (marked[0].id.clone(), marked[0].default_effort.clone(), marked[0].hidden)
        };
        set_default(&mut models, "vendor-b-1", Some("high"));
        assert_eq!(default(&models), ("b".into(), Some("high".into()), false));
        set_default(&mut models, "a", None);
        assert_eq!(default(&models), ("a".into(), Some("low".into()), false), "its own level stays");
        set_default(&mut models, "gateway", None);
        assert_eq!(default(&models), ("gateway".into(), None, true));
        let mut unknown = Vec::new();
        set_default(&mut unknown, "a", None);
        assert!(unknown.is_empty());
    }
}
