//! Which project a folder belongs to: the one it is in, or the one with the repository it is a worktree of, wherever
//! that worktree is. Listing sessions, resuming one and moving over from Orca all ask here, so that they agree.
//!
//! A project's repositories are those [`repos_in`] finds in its folder. A listing goes from them to their worktrees
//! ([`trees`]) and never looks at the folders the sessions name, which can ask for access to protected folders or
//! wait on a network drive; resuming goes from the one folder to its repository ([`Projects::of`]).

use std::path::{Path, PathBuf};

use anyhow::{ensure, Result};
use duolo_core::{
    paths::{is_within, same_folder},
    UserError,
};

use crate::repos_in;

/// A folder and the same folder with links followed, for telling whether a session's folder is inside it without
/// resolving each session's folder.
pub(super) fn both(folder: &Path) -> Vec<PathBuf> {
    let real = folder.canonicalize().ok().filter(|real| real != folder);
    std::iter::once(folder.to_path_buf()).chain(real).collect()
}

/// The home folder and a drive's top are too much to add as a project.
fn too_broad(root: &Path) -> bool {
    root.parent().is_none() || same_folder(&duolo_core::process::home_dir(), root)
}

pub(super) fn check_not_broad(root: &Path) -> Result<()> {
    ensure!(!too_broad(root), UserError::ProjectTooBroad { path: root.display().to_string() });
    Ok(())
}

/// What to add as the project of `folder`, which is in none: its repository's own checkout, or the worktree when a bare
/// repository has none, or the folder itself in no repository. One too broad for a project (dotfiles kept in the
/// home folder) isn't what the folder is about: the folder itself then too. Runs git.
pub(super) fn project_root(folder: &Path) -> PathBuf {
    let repo = duolo_git::main_checkout(folder).or_else(|| duolo_git::repo_root(folder).ok());
    repo.filter(|repo| !too_broad(repo)).unwrap_or_else(|| folder.to_path_buf())
}

/// A worktree of one of a project's repositories. Its folder may have been deleted.
pub(super) struct Tree {
    pub path: PathBuf,
    /// As [`both`].
    pub paths: Vec<PathBuf>,
    repo: Vec<PathBuf>,
}

/// The worktrees of `repos`, by the repositories' own records.
pub(super) fn trees(repos: &[PathBuf]) -> Vec<Tree> {
    let of = |repo: &PathBuf| {
        let places = both(repo);
        duolo_git::linked_worktrees(repo).into_iter().map(move |path| Tree {
            paths: both(&path),
            path,
            repo: places.clone(),
        })
    };
    repos.iter().flat_map(of).collect()
}

struct Root<Id> {
    id: Id,
    root: PathBuf,
    /// As [`both`], resolved once.
    paths: Vec<PathBuf>,
}

/// Projects by their folders.
pub(super) struct Projects<Id>(Vec<Root<Id>>);

impl<Id> Projects<Id> {
    /// Resolves the folders: not under the engine's lock.
    pub fn new(roots: impl IntoIterator<Item = (Id, PathBuf)>) -> Self {
        Self(roots.into_iter().map(|(id, root)| Root { id, paths: both(&root), root }).collect())
    }

    pub fn root(&self, id: &Id) -> Option<&Path>
    where
        Id: PartialEq,
    {
        self.0.iter().find(|p| &p.id == id).map(|p| p.root.as_path())
    }

    pub fn roots(&self) -> impl Iterator<Item = &Path> {
        self.0.iter().map(|p| p.root.as_path())
    }

    /// The project whose folder is `root`, by its real path too: one may have been added through a link.
    pub fn at(&self, root: &Path) -> Option<&Id> {
        let root = both(root);
        let found = self.0.iter().find(|p| p.paths.iter().any(|a| root.iter().any(|b| same_folder(a, b))));
        found.map(|p| &p.id)
    }

    /// The deepest project one of `places` is in, and its folder as it matched (the real one of a linked folder).
    pub fn holding(&self, places: &[PathBuf]) -> Option<(&Id, &Path)> {
        let matched = |p: &'_ Root<Id>| p.paths.iter().position(|path| places.iter().any(|f| is_within(f, path)));
        let found = self.0.iter().filter_map(|p| Some((p, matched(p)?)));
        found.max_by_key(|(p, _)| p.root.components().count()).map(|(p, at)| (&p.id, p.paths[at].as_path()))
    }

    /// The project a worktree belongs to: the one it is in, or else the one its repository is in.
    pub fn of_tree(&self, tree: &Tree) -> Option<&Id> {
        self.holding(&tree.paths).or_else(|| self.holding(&tree.repo)).map(|(id, _)| id)
    }

    /// The project `folder` belongs to. Looks at the folder, and at the project's for the repository of a worktree.
    pub fn of(&self, folder: &Path) -> Option<&Id> {
        if let Some((id, _)) = self.holding(&both(folder)) {
            return Some(id);
        }
        let main = duolo_git::main_checkout(folder)?;
        let (id, root) = self.holding(&both(&main))?;
        has_repo(root, &main).then_some(id)
    }
}

/// Whether `folder` is in the project at `root` or a worktree of a repository there, whichever other projects there are.
pub(super) fn holds(root: &Path, folder: &Path) -> bool {
    let within = |folder: &Path| both(root).iter().any(|r| both(folder).iter().any(|f| is_within(f, r)));
    within(folder) || duolo_git::main_checkout(folder).is_some_and(|main| within(&main) && has_repo(root, &main))
}

fn has_repo(root: &Path, repo: &Path) -> bool {
    let repo = both(repo);
    repos_in(root).iter().any(|r| both(r).iter().any(|a| repo.iter().any(|b| same_folder(a, b))))
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    /// A listing (from the repositories to their worktrees) and resuming (from a folder to its repository) must
    /// name the same project.
    #[test]
    fn both_ways_name_the_same_project() {
        let dir = tempfile::tempdir().unwrap();
        let at = |name: &str| duolo_core::paths::real(dir.path()).unwrap().join(name);
        let repo = |name: &str| {
            fs::create_dir_all(at(name)).unwrap();
            duolo_git::init_repo(&at(name)).unwrap();
        };
        let tree = |of: &str, name: &str| {
            let base = duolo_git::current_branch(&at(of)).unwrap();
            duolo_git::add_worktree(&at(of), &at(name), &name.replace('/', "-"), &base).unwrap();
        };
        // `work` is no repository but has some, one a project of its own; `deep` is further down than any is looked for.
        for name in ["work/shop", "work/api", "work/a/b/c/deep", "alone"] {
            repo(name);
        }
        for (of, name) in [
            ("work/shop", "trees/shop"),
            ("work/api", "trees/api"),
            ("work/a/b/c/deep", "trees/deep"),
            ("alone", "trees/alone"),
            ("alone", "work/alone-too"),
        ] {
            tree(of, name);
        }
        let projects = Projects::new([("work", at("work")), ("api", at("work/api"))]);
        let expected =
            [("trees/shop", Some("work")), ("trees/api", Some("api")), ("trees/deep", None), ("trees/alone", None)];
        let listed: Vec<Tree> = ["work", "work/api"].iter().flat_map(|root| trees(&repos_in(&at(root)))).collect();
        for (name, project) in expected {
            assert_eq!(projects.of(&at(name)).copied(), project, "{name}");
            let found = listed.iter().find(|tree| same_folder(&tree.path, &at(name)));
            assert_eq!(found.and_then(|tree| projects.of_tree(tree)).copied(), project, "{name}, listed");
            let in_work = matches!(name, "trees/shop" | "trees/api");
            assert_eq!(holds(&at("work"), &at(name)), in_work, "{name}");
        }
        // Where a worktree is counts before whose it is.
        assert_eq!(projects.of(&at("work/alone-too")), Some(&"work"));
        assert_eq!(projects.at(&at("work/api")), Some(&"api"));
        assert_eq!(projects.at(&at("work/shop")), None);
        assert_eq!(project_root(&at("trees/alone")), at("alone"));
    }

    #[test]
    fn a_worktree_of_a_bare_repository_is_its_own_project() {
        let dir = tempfile::tempdir().unwrap();
        let root = duolo_core::paths::real(dir.path()).unwrap();
        fs::create_dir_all(root.join("shop")).unwrap();
        duolo_git::init_repo(&root.join("shop")).unwrap();
        let git = |at: &Path, args: &[&str]| {
            let done = std::process::Command::new("git").args(args).current_dir(at).output().unwrap();
            assert!(done.status.success(), "{}", String::from_utf8_lossy(&done.stderr));
        };
        git(&root, &["clone", "-q", "--bare", "shop", "proj/.git"]);
        git(&root.join("proj"), &["worktree", "add", "-q", "-b", "one", "main2"]);
        git(&root.join("proj"), &["worktree", "add", "-q", "-b", "two", "../away"]);
        assert_eq!(project_root(&root.join("proj/main2")), root.join("proj/main2"));
        // The folder around a bare repository holds what is in it, by the folder alone.
        let projects = Projects::new([(1, root.join("proj"))]);
        assert_eq!(projects.of(&root.join("proj/main2")), Some(&1));
        assert_eq!(projects.of(&root.join("away")), None);
        assert!(trees(&repos_in(&root.join("proj"))).is_empty());
    }

    #[test]
    fn a_repository_too_broad_is_not_the_project() {
        let home = duolo_core::process::home_dir();
        assert!(too_broad(&home) && check_not_broad(&home).is_err());
        assert!(!too_broad(&home.join("notes")));
    }
}
