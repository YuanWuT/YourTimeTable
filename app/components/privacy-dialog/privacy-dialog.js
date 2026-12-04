const privacy = require('../../utils/privacy');

Component({
    data: {
        visible: false,
        privacyContractName: '《用户隐私保护指引》',
        referrer: '',
    },

    lifetimes: {
        attached() {
            this._unsubscribePrivacy = privacy.subscribe((state) => {
                this.setData(state);
            });
        },
        detached() {
            if (this._unsubscribePrivacy) {
                this._unsubscribePrivacy();
                this._unsubscribePrivacy = null;
            }
        },
    },

    methods: {
        handleAgree() {
            privacy.agree();
        },
        handleDisagree() {
            privacy.disagree();
        },
        handleOpenContract() {
            privacy.openContract();
        },
        noop() {},
    },
});
