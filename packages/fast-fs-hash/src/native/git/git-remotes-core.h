/**
 * git-remotes-core.h — the branches and remotes a repository's config describes, as git's remote.c reads them: the ref
 * that tracks a branch's upstream, and the one that tracks where it is pushed.
 */

#ifndef _FAST_FS_HASH_GIT_REMOTES_CORE_H
#define _FAST_FS_HASH_GIT_REMOTES_CORE_H

#include "core/NonCopyable.h"
#include "git/git-config-files.h"
#include "git/git-files.h"
#include "git/git-history-core.h"
#include "git/git-refs-core.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <initializer_list>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <utility>
#include <vector>

namespace fast_fs_hash {

  /** A refspec of a remote (gitglossary(7)). */
  struct GitRefspec {
    std::string from;
    std::optional<std::string> to;
    bool negative = false;
    bool pattern = false;  // a `*` in each side it has
    bool matching = false;  // `:`, the branches both ends have

    /** `text` read for a fetch or a push; none where git refuses it. */
    static std::optional<GitRefspec> parse(std::string_view text, bool fetch, size_t hexSize) {
      GitRefspec spec;
      spec.negative = text.starts_with('^');
      text.remove_prefix(spec.negative || text.starts_with('+') ? 1 : 0);
      const size_t colon = text.rfind(':');
      const bool two = colon != std::string_view::npos;
      if (spec.negative && two) {
        return std::nullopt;
      }
      if (!fetch && text == ":") {
        spec.matching = true;
        return spec;
      }
      const std::string_view left = text.substr(0, colon);
      spec.pattern = left.find('*') != std::string_view::npos;
      if (two) {
        spec.to = text.substr(colon + 1);
      }
      if (two ? spec.pattern != (spec.to->find('*') != std::string::npos) : spec.pattern && fetch && !spec.negative) {
        return std::nullopt;
      }
      spec.from = left == "@" ? "HEAD" : left;
      const auto valid = [&spec](std::string name) {
        if (const size_t star = name.find('*'); spec.pattern && star != std::string::npos) {
          name[star] = 'x';
        }
        return git_ref_name_valid_(name);
      };
      std::string oid;
      bool taken = false;
      if (spec.negative) {
        taken = valid(spec.from) && !(left.size() == hexSize && git_take_oid_(left, hexSize, oid));
      } else if (fetch) {
        taken = (left.empty() || valid(spec.from)) && (!two || spec.to->empty() || valid(*spec.to));
      } else {
        taken = (left.empty() || !spec.pattern || valid(spec.from)) && valid(two ? *spec.to : spec.from);
      }
      return taken ? std::optional(std::move(spec)) : std::nullopt;
    }
  };

  class GitRemotes : NonCopyable {
   public:
    /** `commonDir`: where the files older than a remote's config may lie. */
    GitRemotes(const std::vector<GitConfigEntry> & entries, std::string commonDir, size_t hexSize) :
      commonDir_(std::move(commonDir)), hexSize_(hexSize) {
      this->valid_ = std::ranges::all_of(entries, [this](const GitConfigEntry & entry) {
        return this->take_(entry);
      });
      for (Remote & remote : this->remotes_) {
        for (std::string & url : remote.pushUrls) {
          this->rewrites_.apply(url);
        }
        const bool pushed = !remote.pushUrls.empty();
        for (std::string & url : remote.urls) {
          if (!pushed) {
            this->addPushUrl_(remote, url);
          }
          this->rewrites_.apply(url);
        }
      }
    }

    /** Whether git takes every entry. */
    bool valid() const noexcept { return this->valid_; }

    /** The ref that tracks the upstream of `branch`, named as below refs/heads/, into `ref`, there or not. */
    GitFound upstream(const std::string & branch, GitRefStore & refs, std::string & ref) const {
      const Branch * const of = this->branch_(branch);
      if (of == nullptr || !of->remote || !of->merge) {
        return GitFound::NONE;
      }
      Remote remote;
      if (const GitFound found = this->remote_(*of->remote, remote); found != GitFound::YES) {
        return found;
      }
      if (track_(remote.fetch, *of->merge, ref)) {
        return GitFound::YES;
      }
      if (*of->remote != ".") {
        return GitFound::NONE;
      }
      ref = refs.findSole(*of->merge, !this->warnAmbiguous_);
      ref = ref.empty() ? *of->merge : ref;
      return refs.failed() ? GitFound::UNTOLD : GitFound::YES;
    }

    /** The ref that tracks the one git push, asked for no refspec, updates from `branch`, as upstream(). */
    GitFound pushed(const std::string & branch, GitRefStore & refs, std::string & ref) const {
      const Branch * const of = this->branch_(branch);
      Remote remote;
      if (of != nullptr && of->remote && of->merge) {  // git asks for its upstream's first, and may fail there
        if (const GitFound found = this->remote_(*of->remote, remote); found != GitFound::YES) {
          return found;
        }
      }
      const std::string fetched = of != nullptr && of->remote ? *of->remote
        : this->remotes_.size() == 1                          ? this->remotes_[0].name
                                                              : std::string("origin");
      const std::string name = of != nullptr && of->pushRemote ? *of->pushRemote
        : this->pushDefault_                                   ? *this->pushDefault_
                                                               : fetched;
      if (const GitFound found = this->remote_(name, remote); found != GitFound::YES) {
        return found;
      }
      std::string full = "refs/heads/" + branch;
      if (!remote.push.empty()) {
        std::string there;
        return track_(remote.push, full, there) ? this->tracking_(remote, there, ref) : GitFound::NONE;
      }
      if (remote.mirror || this->mode_ == Push::SAME_NAME) {
        return this->tracking_(remote, full, ref);
      }
      if (this->mode_ == Push::NOTHING) {
        return GitFound::NONE;
      }
      if (this->mode_ == Push::SIMPLE && name != fetched) {
        return this->tracking_(remote, full, ref);  // as git push, from 2.98 on (branch_get_push_simple)
      }
      const GitFound found = this->upstream(branch, refs, ref);
      if (found != GitFound::YES || this->mode_ == Push::UPSTREAM) {
        return found;
      }
      const GitFound tracked = this->tracking_(remote, full, full);
      return tracked == GitFound::YES && full != ref ? GitFound::NONE : tracked;
    }

   private:
    /** push.default: SIMPLE where the two that follow agree, or SAME_NAME to another remote than the branch's. */
    enum class Push : uint8_t { SIMPLE, UPSTREAM, SAME_NAME, NOTHING };

    struct Branch {
      std::optional<std::string> remote;
      std::optional<std::string> pushRemote;
      std::optional<std::string> merge;  // the first
    };

    struct Remote {
      std::string name;
      std::vector<std::string> urls;
      std::vector<std::string> pushUrls;
      std::vector<GitRefspec> fetch;
      std::vector<GitRefspec> push;
      bool mirror = false;
      bool configured = false;
    };

    /** A `url.<base>`, and the starts of a URL it is put in place of. */
    struct Rewrite {
      std::string base;
      std::vector<std::string> starts;
    };

    /** The `insteadOf` or `pushInsteadOf` of the config. */
    struct Rewrites {
      std::vector<Rewrite> all;

      void add(std::string_view base, const std::string & start) {
        auto at = std::ranges::find(this->all, base, &Rewrite::base);
        if (at == this->all.end()) {
          at = this->all.insert(at, Rewrite{.base = std::string(base)});
        }
        at->starts.push_back(start);
      }

      /** Puts the base in place of the longest start `url` has, the first of several; false for none. */
      bool apply(std::string & url) const {
        const std::string * base = nullptr;
        size_t longest = 0;
        for (const Rewrite & rewrite : this->all) {
          for (const std::string & start : rewrite.starts) {
            if (url.starts_with(start) && (base == nullptr || start.size() > longest)) {
              base = &rewrite.base;
              longest = start.size();
            }
          }
        }
        if (base == nullptr) {
          return false;
        }
        url.replace(0, longest, *base);
        return true;
      }
    };

    const Branch * branch_(const std::string & name) const {
      const auto at = this->branches_.find(name);
      return at == this->branches_.end() ? nullptr : &at->second;
    }

    static void addUrl_(std::vector<std::string> & urls, const std::string & url) {
      if (url.empty()) {
        urls.clear();
      } else {
        urls.push_back(url);
      }
    }

    void addPushUrl_(Remote & remote, std::string url) const {
      if (this->pushRewrites_.apply(url)) {
        addUrl_(remote.pushUrls, url);
      }
    }

    /** Takes an entry; false where git fails on it. */
    bool take_(const GitConfigEntry & entry) {
      const auto & [key, value] = entry;
      const std::string_view all = key;
      const size_t first = all.find('.');
      const size_t last = all.rfind('.');
      const std::string_view section = all.substr(0, first);
      const std::string_view name = all.substr(last + 1);
      const bool named = last != first;
      const std::string_view of = named ? all.substr(first + 1, last - first - 1) : std::string_view();
      if (section == "branch") {
        return !named || (!of.empty() && this->takeBranch_(std::string(of), name, value));
      }
      if (section == "remote") {
        if (named) {
          return of.starts_with('/') || this->takeRemote_(of, name, value);
        }
        this->pushDefault_ = name == "pushdefault" ? value : this->pushDefault_;
        return name != "pushdefault" || value;
      }
      if (section == "url" && named && (name == "insteadof" || name == "pushinsteadof")) {
        if (value) {
          (name == "insteadof" ? this->rewrites_ : this->pushRewrites_).add(of, *value);
        }
        return value.has_value();
      }
      if (key == "transfer.credentialsinurl") {
        this->credentials_ = value.value_or(std::string());
        return value.has_value();
      }
      if (key == "core.warnambiguousrefs") {
        this->warnAmbiguous_ = git_config_truth_(value).value_or(true);
      }
      return key != "push.default" || (value && this->takeMode_(*value));
    }

    bool takeMode_(std::string_view value) {
      this->mode_ = value == "nothing"               ? Push::NOTHING
        : value == "matching" || value == "current"  ? Push::SAME_NAME
        : value == "upstream" || value == "tracking" ? Push::UPSTREAM
                                                     : Push::SIMPLE;
      return this->mode_ != Push::SIMPLE || value == "simple";
    }

    bool takeBranch_(std::string of, std::string_view name, const std::optional<std::string> & value) {
      Branch & branch = this->branches_[std::move(of)];
      std::optional<std::string> * const field = name == "remote" ? &branch.remote
        : name == "pushremote"                                    ? &branch.pushRemote
        : name == "merge"                                         ? &branch.merge
                                                                  : nullptr;
      if (field == nullptr) {
        return true;
      }
      if (field != &branch.merge || !branch.merge) {
        *field = value;
      }
      return value.has_value();
    }

    bool takeRemote_(std::string_view of, std::string_view name, const std::optional<std::string> & value) {
      auto at = std::ranges::find(this->remotes_, of, &Remote::name);
      if (at == this->remotes_.end()) {
        at = this->remotes_.insert(at, Remote{.name = std::string(of), .configured = true});
      }
      const auto isOneOf = [name](std::initializer_list<std::string_view> names) {
        return std::ranges::find(names, name) != names.end();
      };
      if (isOneOf({"mirror", "skipdefaultupdate", "skipfetchall", "prune", "prunetags"})) {
        const std::optional<bool> truth = git_config_truth_(value);
        if (name == "mirror") {
          at->mirror = truth.value_or(false);
        }
        return truth.has_value();
      }
      if (!value) {
        return !isOneOf(
          {"url",
           "pushurl",
           "push",
           "fetch",
           "receivepack",
           "uploadpack",
           "proxy",
           "proxyauthmethod",
           "vcs",
           "serveroption",
           "negotiationrestrict",
           "negotiationinclude",
           "followremotehead"}
        );
      }
      if (name == "url" || name == "pushurl") {
        addUrl_(name == "url" ? at->urls : at->pushUrls, *value);
      } else if (name == "fetch" || name == "push") {
        std::optional<GitRefspec> spec = GitRefspec::parse(*value, name == "fetch", this->hexSize_);
        if (!spec) {
          return false;
        }
        (name == "fetch" ? at->fetch : at->push).push_back(std::move(*spec));
      }
      return true;
    }

    /** The remote `name`, a configured one's or a URL, into `out`. */
    GitFound remote_(const std::string & name, Remote & out) const {
      const auto at = std::ranges::find(this->remotes_, name, &Remote::name);
      out = at == this->remotes_.end() ? Remote{.name = name} : *at;
      if (out.urls.empty()) {
#ifndef _WIN32
        const bool folder = name.find('/') != std::string::npos;
#else
        const bool folder = name.find_first_of("/\\") != std::string::npos;
#endif
        if (
          !name.empty() && name != "." && name != ".." && !folder &&
          (git_exists_(this->commonDir_ + "/remotes/" + name) || git_exists_(this->commonDir_ + "/branches/" + name))
        ) {
          return GitFound::UNTOLD;  // a remote as git kept one before it had config for it
        }
        std::string url = name;
        this->rewrites_.apply(url);
        addUrl_(out.urls, url);
        this->addPushUrl_(out, name);
      }
      if (out.urls.empty()) {
        return GitFound::NONE;
      }
      if (this->credentials_ == "die") {
        const bool may = std::ranges::any_of(out.urls, [](const std::string & url) {
          return url.find("://") != std::string::npos && url.find('@') != std::string::npos;
        });
        return may ? GitFound::UNTOLD : GitFound::YES;
      }
      const bool known = !this->credentials_ || this->credentials_ == "warn" || this->credentials_ == "allow";
      return known ? GitFound::YES : GitFound::NONE;
    }

    /** Where `remote`'s ref `there` is tracked, into `ref`: for a URL, by the one remote pushed to there. */
    GitFound tracking_(const Remote & remote, const std::string & there, std::string & ref) const {
      const auto urlsOf = [](const Remote & one) -> const std::vector<std::string> & {
        return one.pushUrls.empty() ? one.urls : one.pushUrls;
      };
      const Remote * by = &remote;
      if (const std::vector<std::string> & urls = urlsOf(remote); !remote.configured && urls.size() == 1) {
        for (const Remote & other : this->remotes_) {
          const std::vector<std::string> & others = urlsOf(other);
          if (std::ranges::find(others, urls[0]) != others.end()) {
            if (by != &remote) {
              by = &remote;
              break;
            }
            by = &other;
          }
        }
      }
      std::string found;
      if (!track_(by->fetch, there, found)) {
        return GitFound::NONE;
      }
      ref = std::move(found);
      return GitFound::YES;
    }

    /** `name` by the pattern `from`, put into `to`'s; false where it does not match. */
    static bool match_(const std::string & from, const std::string & name, const std::string & to, std::string & out) {
      const size_t star = from.find('*');
      const std::string_view tail = std::string_view(from).substr(star + 1);
      if (name.size() + 1 < from.size() || name.compare(0, star, from, 0, star) != 0 || !name.ends_with(tail)) {
        return false;
      }
      out = to;
      out.replace(to.find('*'), 1, name, star, name.size() + 1 - from.size());
      return true;
    }

    /** Where `specs` put the ref `name`, into `out`; false for nowhere. */
    static bool track_(const std::vector<GitRefspec> & specs, const std::string & name, std::string & out) {
      // git holds a negative one against what the others' right sides make of the name, as if it stood there
      const auto excluded = [&specs](const std::string & one) {
        std::string unused;
        return std::ranges::any_of(specs, [&](const GitRefspec & spec) {
          return spec.negative && (spec.pattern ? match_(spec.from, one, spec.from, unused) : spec.from == one);
        });
      };
      for (const GitRefspec & spec : specs) {
        std::string one = name;
        if (
          !spec.negative &&
          (spec.pattern ? match_(spec.to.value_or(spec.from), name, spec.from, one)
                        : spec.matching || spec.from == name) &&
          excluded(one)
        ) {
          return false;
        }
      }
      for (const GitRefspec & spec : specs) {
        if (spec.negative || !spec.to) {
          continue;
        }
        if (spec.pattern) {
          if (match_(spec.from, name, *spec.to, out)) {
            return true;
          }
        } else if (spec.from == name) {
          out = *spec.to;
          return true;
        }
      }
      return false;
    }

    std::string commonDir_;
    size_t hexSize_;
    std::unordered_map<std::string, Branch> branches_;
    std::vector<Remote> remotes_;  // in the order the config first names them
    Rewrites rewrites_;
    Rewrites pushRewrites_;
    std::optional<std::string> pushDefault_;
    std::optional<std::string> credentials_;  // transfer.credentialsInUrl
    Push mode_ = Push::SIMPLE;
    bool warnAmbiguous_ = true;  // core.warnAmbiguousRefs: where false git looks for one ref alone
    bool valid_ = false;
  };

}  // namespace fast_fs_hash

#endif
