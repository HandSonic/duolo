//! SQL an agent suggests for a query the user has open. Only shown: nothing runs until the user accepts it there.
use super::*;

#[derive(Debug, Clone, Serialize)]
pub(super) struct Proposal {
    id: String,
    #[serde(skip)]
    task: TaskId,
    connection: String,
    /// The number of the query it changes, as the user's reference to it says; none for a new one.
    query: Option<u64>,
    sql: String,
    note: String,
    /// Unix milliseconds.
    at: u64,
}

#[derive(Default)]
pub(super) struct Proposals(VecDeque<Proposal>);

const MAX: usize = 32;

impl Proposals {
    /// A later suggestion for the same query takes the place of the earlier one. New queries are each their own,
    /// unless the agent repeats itself.
    fn add(&mut self, new: Proposal) {
        self.0.retain(|p| {
            let same = if new.query.is_some() { p.query == new.query } else { p.query.is_none() && p.sql == new.sql };
            p.task != new.task || p.connection != new.connection || !same
        });
        self.0.push_back(new);
        if self.0.len() > MAX {
            self.0.pop_front();
        }
    }

    pub(super) fn of(&self, task: TaskId, known: impl Fn(&str) -> bool) -> Vec<&Proposal> {
        self.0.iter().filter(|p| p.task == task && known(&p.connection)).collect()
    }
}

impl Database {
    pub(super) fn propose(&mut self, params: ToolCallParams) -> Result<Value, PluginError> {
        let (c, _) = self.granted(&params)?;
        let args = &params.arguments;
        let sql = args["sql"].as_str().unwrap_or_default().trim();
        if sql.is_empty() || sql.len() > 16384 {
            return Err(PluginError::new(ErrorCode::InvalidParams, "sql: 1 to 16384 bytes"));
        }
        let id = uuid::Uuid::new_v4().to_string();
        self.proposals.add(Proposal {
            id: id.clone(),
            task: params.task,
            connection: c.id,
            query: args["query"].as_u64(),
            sql: sql.into(),
            note: args["note"].as_str().unwrap_or_default().trim().chars().take(200).collect(),
            at: now_ms(),
        });
        Ok(json!({"status":"proposed","proposal":id,"executed":false}))
    }

    /// The user accepted or discarded a suggestion.
    pub(super) fn settle(&mut self, args: Value) -> Result<Value, PluginError> {
        #[derive(Deserialize)]
        struct Settle {
            task: TaskId,
            id: String,
        }
        let Settle { task, id } = parse(args)?;
        self.proposals.0.retain(|p| p.task != task || p.id != id);
        Ok(Value::Null)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_later_suggestion_replaces_only_the_same_query() {
        let mut all = Proposals::default();
        let suggest = |query: Option<u64>, sql: &str| Proposal {
            id: sql.into(),
            task: TaskId(1),
            connection: "a".into(),
            query,
            sql: sql.into(),
            note: String::new(),
            at: 0,
        };
        for (query, sql) in
            [(None, "revenue"), (None, "refunds"), (None, "revenue"), (Some(1), "old"), (Some(1), "new")]
        {
            all.add(suggest(query, sql));
        }
        let left: Vec<_> = all.of(TaskId(1), |_| true).iter().map(|p| p.sql.as_str()).collect();
        assert_eq!(left, ["refunds", "revenue", "new"]);
    }
}
